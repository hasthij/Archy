"use strict";

const tauri = window.__TAURI__;
const invoke = tauri ? tauri.core.invoke : async () => { throw new Error("not running inside Archy"); };
const fileSrc = (p) => (tauri ? tauri.core.convertFileSrc(p) : "");

let settings = null;
let presets = [];
let clips = [];
let filter = "all";
let view = "home";

// Starred clips (window-only, by path) feed the Home page.
let stars = new Set((() => { try { return JSON.parse(localStorage.getItem("archy-stars")) || []; } catch { return []; } })());
let selected = null; // path of the clip shown in the Clips inspector
function toggleStar(c) {
  if (!stars.delete(c.path)) stars.add(c.path);
  try { localStorage.setItem("archy-stars", JSON.stringify([...stars])); } catch {}
  document.querySelectorAll(".star").forEach((b) => b.classList.toggle("on", stars.has(b.dataset.path)));
  if (view === "home") renderHome();
  else if (view === "clips") { $("#clips").dataset.key = ""; renderClips(); }
}

// ---------- small DOM helpers (never innerHTML with data) ----------
function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") n.className = v;
    else if (k === "text") n.textContent = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else if (v === true) n.setAttribute(k, "");
    else if (v !== false && v != null) n.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k != null) n.append(k);
  return n;
}
const $ = (s) => document.querySelector(s);

// A script error never leaves the app silently broken: say so once in plain words and keep the details in archy.log.
let lastErrorAt = 0;
function reportError(what) {
  const text = String((what && (what.stack || what.message)) || what || "unknown");
  if (Date.now() - lastErrorAt < 8000) return;      // the log gets one line per 8 seconds too, so a loop cannot flood it
  invoke("log_ui_error", { message: text }).catch(() => {});      // one notice at a time, not a flood
  lastErrorAt = Date.now();
  toast("Something went wrong inside Archy. Your clips are safe. If it keeps happening, open the log in Settings > General.");
}
// The browser says this when a resize takes more than one frame to settle. Nothing is broken, so it must not alarm anyone.
const HARMLESS = /^ResizeObserver loop/;
window.addEventListener("error", (e) => { if (!HARMLESS.test(e.message || "")) reportError(e.error || e.message); });
window.addEventListener("unhandledrejection", (e) => reportError(e.reason));

let toastTimer;
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2600);
}

// ---------- navigation ----------
// Pages under Settings (the rail's gear); Games and Voice also have rail buttons.
const SETTINGS_PAGES = ["recording", "games", "audio", "hotkeys", "sounds", "storage", "explorer", "appearance", "general"];

/// In-app confirm window (replaces the browser's native confirm box).
function askConfirm(title, text, okLabel, onOk, onCancel) {
  const prev = document.activeElement;
  let done = false;
  const close = (ok) => { if (done) return; done = true; wrap.remove(); document.removeEventListener("keydown", key, true); prev?.focus?.(); if (!ok) onCancel?.(); };
  const key = (e) => { if (e.key === "Escape") { e.stopPropagation(); close(false); } };
  const ok = el("button", { class: "btn pri primary", onclick: () => { close(true); onOk(); } }, el("span", { text: okLabel }));
  const wrap = el("div", { class: "modal confirm", role: "dialog", "aria-modal": "true", "aria-label": title, onclick: (e) => { if (e.target === wrap) close(false); } },
    el("div", { class: "cbox" },
      el("h2", { text: title }), el("p", { text }),
      el("div", { class: "cact" }, el("button", { class: "btn", onclick: () => close(false) }, el("span", { text: onCancel ? "Not now" : "Stay" })), ok)));
  document.addEventListener("keydown", key, true);
  document.body.append(wrap);
  ok.focus();
}

function show(name) {
  // Editing a clip: stay put unless the user agrees to drop their unsaved work.
  if (window.editorOpen?.() && name !== "editor") {
    if (window.editorBusy?.()) { toast("Exporting: wait for it to finish first"); return; }
    if (!window.editorUnsaved?.()) { window.closeEditor(); show(name); return; }
    if (window.editorAutoSave?.()) {
      window.editorFlush().then((ok) => { if (ok) { window.closeEditor(); show(name); } else toast("Could not save, so the editor stays open"); });
      return;
    }
    askConfirm("Leave the editor?", "This project has changes you haven't saved. Use Save project first, or leave and lose them.", "Leave without saving", () => { window.closeEditor(); show(name); });
    return;
  }
  const was = view;
  view = name;
  if (name !== "audio") stopMonitor();
  const inSettings = SETTINGS_PAGES.includes(name);
  document.querySelectorAll(".settings-nav .nav").forEach((b) => b.setAttribute("aria-current", b.dataset.view === name ? "page" : "false"));
  // The rail lights its own button, or the gear for any other settings page.
  const railHit = [...document.querySelectorAll(".rail-btn")].some((b) => b.dataset.view === name);
  document.querySelectorAll(".rail-btn").forEach((b) => b.setAttribute("aria-current",
    b.dataset.view === name || (!railHit && inSettings && b.dataset.group === "settings") ? "page" : "false"));
  $("#settings-nav").hidden = !inSettings;
  stopPreview();
  document.querySelectorAll(".view").forEach((v) => { v.hidden = v.id !== `view-${name}`; if (!v.hidden) { v.classList.remove("pg-in"); void v.offsetWidth; v.classList.add("pg-in"); } });
  if (name === "clips") { if (was !== "clips") markSeen(); loadClips().then(() => renderClips()); }
  if (name === "home") loadClips().then(renderHome);
  if (name === "editor") renderEdRecent();
  if (name === "projects") loadProjects();
  // The apps list is skipped while this page is hidden, so fetch it the moment the page opens.
  if (name === "audio") loadApps();
}

// ---------- projects ----------
const fmtLen = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
async function loadProjects() {
  let list; try { list = await invoke("list_projects"); } catch { list = []; }
  $("#pj-empty").hidden = list.length > 0;
  $("#pj-list").replaceChildren(...list.map((p) => el("div", { class: "pj-row" },
    el("div", { class: "pj-info" },
      el("button", { class: "pj-name", type: "button", text: p.name, title: "Open this project",
        style: "background:none;border:0;padding:0;color:inherit;font:inherit;text-align:left;cursor:pointer",
        onclick: () => { show("editor"); window.openProject(p.path); } }),
      el("div", { class: "pj-sub" }, whenEl(p.modified), ` · ${p.files} clip${p.files === 1 ? "" : "s"} inside${p.duration ? ` · ${fmtLen(p.duration)}` : ""} · ${MB(p.bytes)}`)),
    el("div", { class: "pj-act" },
      el("button", { class: "btn primary", text: "Open", onclick: () => { show("editor"); window.openProject(p.path); } }),
      el("button", { class: "btn", text: "Rename", title: "Give this project a new name", onclick: (e) => startProjectRename(e.currentTarget.closest(".pj-row").querySelector(".pj-name"), p) }),
      el("button", { class: "btn", text: "Copy", title: "Make a duplicate of this project", onclick: async () => { try { const c = await invoke("copy_project", { path: p.path }); toast(`Copied as ${c.name}`); loadProjects(); } catch (x) { toast(String(x)); } } }),
      el("button", { class: "btn", text: "Show file", title: "Find the file to send to someone", onclick: () => invoke("reveal_project", { path: p.path }).catch((x) => toast(String(x))) }),
      el("button", { class: "btn", text: "Delete", onclick: () => askConfirm(`Delete ${p.name}?`, "The project file goes to the Recycle Bin. The clips in your library are not touched.", "Delete",
        async () => { try { await invoke("recycle_project", { path: p.path }); toast("Project deleted. It is in the Recycle Bin"); loadProjects(); } catch (x) { toast(String(x)); } }) })))));
}
/// Inline rename of a project on the Projects page. Enter saves, Escape cancels, blur saves.
function startProjectRename(nameEl, p) {
  if (nameEl.querySelector("input")) return;
  const input = el("input", { class: "rename-input", value: p.name, "aria-label": "Project name", maxlength: "80", spellcheck: "false" });
  nameEl.replaceChildren(input);
  input.focus(); input.select();
  let busy = false;
  const cancel = () => { nameEl.textContent = p.name; };
  const save = async () => {
    if (busy) return;
    const name = input.value.trim();
    if (!name || name === p.name) return cancel();
    busy = true;
    try {
      const e = await invoke("rename_project", { path: p.path, name });
      window.projectRenamed?.(p.path, e);
      toast("Renamed");
      loadProjects();
    } catch (x) { toast(String(x)); busy = false; input.focus(); }
  };
  input.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") save();
    else if (e.key === "Escape") { busy = true; cancel(); }
  });
  input.addEventListener("blur", () => { if (!busy) save(); });
}
window.loadProjects = loadProjects;

// Projects page tabs: Projects | Editing Assets (the library mounts the first time it is opened).
let assetsCtl = null;
function pjTab(name) {
  document.querySelectorAll(".pj-tab").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === name)));
  $("#pj-projects").hidden = name !== "projects";
  $("#pj-assets").hidden = name !== "assets";
  $("#pj-root").classList.toggle("wide", name === "assets");
  if (name === "assets") { if (!assetsCtl) assetsCtl = window.Assets.mount($("#pj-assets"), {}); else assetsCtl.reload(); }
  else assetsCtl?.stop();
}
document.querySelectorAll(".pj-tab").forEach((b) => b.addEventListener("click", () => pjTab(b.dataset.tab)));
window.showAssets = () => { show("projects"); pjTab("assets"); };
$("#pj-folder").addEventListener("click", () => invoke("open_projects_folder").catch((x) => toast(String(x))));
$("#pj-import").addEventListener("click", () => $("#pj-file").click());
/// Adds a .archyproj someone sent to the Projects folder; `openAfter` then opens it in the editor.
let importOpens = false;
async function importProject(f, openAfter) {
  if (!/\.archyproj$/i.test(f.name)) { toast("That is not an Archy project file (.archyproj)"); return; }
  try {
    const p = await invoke("import_project", await f.arrayBuffer(), { headers: { "x-name": encodeURIComponent(f.name) } });
    toast(`Added ${p.name}`);
    if (openAfter) { show("editor"); window.openProject(p.path); } else loadProjects();
  } catch (x) { toast(String(x)); }
}
$("#pj-file").addEventListener("change", (e) => {
  const f = e.target.files[0]; e.target.value = "";
  const openAfter = importOpens; importOpens = false;
  if (f) importProject(f, openAfter);
});
$("#ed-import-proj").addEventListener("click", () => { importOpens = true; $("#pj-file").click(); });
// Drop a .archyproj anywhere in the window: it is added and opened straight away.
const hasFiles = (e) => e.dataTransfer?.types.includes("Files");
document.addEventListener("dragover", (e) => { if (hasFiles(e)) e.preventDefault(); });
document.addEventListener("drop", (e) => {
  const f = [...(e.dataTransfer?.files || [])].find((x) => /\.archyproj$/i.test(x.name));
  if (!f) return;
  e.preventDefault(); e.stopPropagation();
  importProject(f, true);
}, true);

// Icons (24x24 paths) shared by the new Hybrid UI.
const ICO = {
  clips: '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="M10 9.5v5l4-2.5z"/>',
  library: '<rect x="3" y="3" width="7.5" height="7.5" rx="1.5"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="1.5"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="1.5"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.5"/>',
  star: '<path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z"/>',
  play: '<path d="M8 5v14l11-7z"/>',
  scissors: '<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4 8.1 15.9M14.5 14.5 20 20M8.1 8.1 12 12"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  share: '<path d="M12 3v12M7 8l5-5 5 5M5 14v5h14v-5"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  wrench: '<path d="M14.5 6.5a4 4 0 0 1 5-3l-2.7 2.7 1 2 2 1L22 6.7a4 4 0 0 1-5.3 4.6L8 20a2.1 2.1 0 0 1-3-3l8.7-8.7a4 4 0 0 1 .8-1.8z"/>',
  pause: '<path d="M9 5v14M15 5v14"/>',
  crop: '<path d="M7 4H4v16h3M17 4h3v16h-3M8 12h8M10 10l-2 2 2 2M14 10l2 2-2 2"/>',
  compress: '<path d="M4 9h16M4 15h16M12 3v4m0-4-2 2m2-2 2 2M12 21v-4m0 4-2-2m2 2 2-2"/>',
  download: '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>',
  check: '<path d="m5 12 5 5 9-10"/>',
  wand: '<path d="m5 19 11-11M14 4l1-2 1 2 2 1-2 1-1 2-1-2-2-1zM19 12l.7-1.4.7 1.4 1.4.7-1.4.7-.7 1.4-.7-1.4-1.4-.7z"/>',
  trash: '<path d="M5 7h14M9 7V4h6v3M7 7l1 13h8l1-13"/>',
};
const GR = [["#ff7a45","#7a1f5c"],["#4d8dff","#10205a"],["#3ddc97","#0b3b3a"],["#ffc857","#6a2a12"],["#b58cff","#1d1450"],["#ff5468","#3a0f26"],["#58d3ff","#0b2a4a"],["#9be15d","#1c3a14"]];
function ico(k, size) {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 24 24");
  s.setAttribute("aria-hidden", "true");
  if (size) { s.setAttribute("width", size); s.setAttribute("height", size); }
  s.innerHTML = ICO[k];
  return s;
}

// Grid / Large / List segment in the Clips toolbar (window-only pref).
const LAYOUTS = [["grid", "Grid"], ["lg", "Large"], ["list", "List"]];
const layoutNow = () => (uiPrefs.library === "lg" || uiPrefs.library === "list" ? uiPrefs.library : (uiPrefs.library === "table" ? "list" : "grid"));
function renderLayoutSwitch() {
  const box = $("#clip-view");
  box.replaceChildren(...LAYOUTS.map(([v, name]) => el("button", { text: name, "aria-pressed": String(layoutNow() === v),
    onclick: () => { setUi({ library: v }); $("#clips").dataset.key = ""; renderClips(); renderLayoutSwitch(); } })));
}
renderLayoutSwitch();

document.querySelectorAll(".nav").forEach((b) => b.addEventListener("click", () => show(b.dataset.view)));
window.showView = show; // for welcome.js

// ---------- status ----------
let statusSig = "";
async function refreshStatus() {
  if (document.hidden) return;
  let s;
  try { s = await invoke("get_status"); } catch { return; }
  // Same state as last time: leave the DOM alone (no rebuild, no repaint).
  const sig = JSON.stringify([s, gameLabel(), captureLabel(), settings?.hotkey_save, settings?.hotkey_save_long, settings?.clip_seconds, settings?.long_clip_seconds, settings?.voice_enabled, settings?.voice_phrases?.[0]?.text]);
  if (sig === statusSig) return;
  statusSig = sig;
  const box = $("#status");
  box.className = "status";
  box.replaceChildren();
  $("#game-btn").textContent = gameLabel();
  $("#capture-btn").textContent = captureLabel();
  const keys = $("#keys");
  if (settings) {
    const phrase = settings.voice_enabled && settings.voice_phrases[0] ? [el("span", { class: "sep", text: "·" }), `or say "${settings.voice_phrases[0].text}"`] : [];
    keys.replaceChildren(
      el("kbd", { text: settings.hotkey_save }), `last ${settings.clip_seconds} s`,
      el("span", { class: "sep", text: "·" }),
      el("kbd", { text: settings.hotkey_save_long }), `last ${settings.long_clip_seconds} s`, ...phrase);
  }
  if (!s.running) {
    box.classList.add("warn");
    box.append(
      el("span", { class: "dot warn" }),
      el("b", { text: "Recorder isn't running" }),
      el("button", { class: "btn primary", text: "Start in tray", onclick: startInTray }));
    return;
  }
  const states = {
    recording: ["dot on", `Recording ${s.game}`, s.detail, "recording"],
    waiting: ["dot", "Waiting for a game", "Recording starts by itself", ""],
    paused: ["dot warn", "Paused", "Resume from the tray icon or your pause hotkey", "warn"],
  };
  const [dot, title, detail, kind] = states[s.state] || ["dot", s.state, "", ""];
  if (kind) box.classList.add(kind);
  box.append(el("span", { class: dot }), el("b", { text: title }), detail ? el("span", { class: "detail", text: detail }) : null,
    // Running but no icon (e.g. Windows started it before the taskbar was ready): puts it back.
    el("button", { class: "btn", text: "Show in tray", title: "Puts the Archy icon back in the tray if it's missing", onclick: startInTray }));
}

// Starts the recorder in the tray (or, if it's already running, makes it show
// its tray icon again) and keeps it there by starting it with Windows too.
async function startInTray() {
  try {
    await invoke("start_recorder");
    if (settings && !settings.start_with_windows) await save({ start_with_windows: true }, "Archy is in the tray and will start with Windows");
    else toast("Archy is in the tray");
  } catch (e) { toast(String(e)); }
  setTimeout(refreshStatus, 1500);
}

// ---------- which game to record ----------
// Automatic = the game being played; or a game the user picked from the open
// apps, recorded whether or not it's in front (settings.record_target).
const screenName = () => (monitors.find((m) => m.id === settings.capture_monitor)?.label || "Whole screen").split(" · ")[0];
const gameLabel = () => settings?.capture === "screen" ? `Record: ${monitors.length > 1 ? screenName() : "whole screen"}`
  : settings?.record_target ? `Game: ${settings.record_target.replace(/\.exe$/i, "")}` : "Game: Automatic";

function closeGameMenu() {
  $("#game-menu").hidden = true;
  $("#game-btn").setAttribute("aria-expanded", "false");
}

async function openGameMenu() {
  const menu = $("#game-menu");
  if (!menu.hidden) { closeGameMenu(); return; }
  menu.replaceChildren(el("p", { class: "sub", text: "Looking for open apps…" }));
  menu.hidden = false;
  $("#game-btn").setAttribute("aria-expanded", "true");
  let apps = [];
  try { apps = await invoke("running_apps"); } catch {}
  await loadMonitors();
  const listed = (exe) => settings.games.some((g) => g.toLowerCase() === exe.toLowerCase());
  // Your listed games first, then everything else that's open.
  apps.sort((a, b) => Number(listed(b.exe)) - Number(listed(a.exe)) || a.title.localeCompare(b.title));
  const whole = settings.capture === "screen";
  const current = (settings.record_target || "").toLowerCase();
  const item = (label, sub, exe) => el("button", {
    class: "game-item", role: "menuitemradio", "aria-checked": String(!whole && current === exe.toLowerCase()),
    onclick: () => { closeGameMenu(); save({ record_target: exe, capture: "window" }, exe ? `Recording ${label}` : "Back to automatic"); },
  }, el("b", { text: label }), el("span", { text: sub }));
  // Whole screen: records all the time, no game needed (overlays and popups show in clips).
  const screens = (monitors.length ? monitors : [{ id: "", label: "Whole screen" }]).map((m) => el("button", {
    class: "game-item", role: "menuitemradio",
    "aria-checked": String(whole && (settings.capture_monitor || "") === m.id),
    onclick: () => { closeGameMenu(); save({ capture: "screen", capture_monitor: m.id, record_target: "" }, `Recording ${m.label}`); },
  }, el("b", { text: monitors.length > 1 ? `Whole screen: ${m.label.split(" · ")[0]}` : "Record the whole screen" }),
    el("span", { text: `${m.label} · records all the time, no game needed` })));
  const find = el("input", { class: "input game-find", type: "search", placeholder: "Search apps…", "aria-label": "Search open apps" });
  const list = el("div", {});
  const fill = () => {
    const q = find.value.trim().toLowerCase();
    const hits = apps.filter((a) => !q || a.title.toLowerCase().includes(q) || a.exe.toLowerCase().includes(q));
    list.replaceChildren(
      ...(q ? [] : [item("Automatic", "The game you're playing (from your list, or " + (settings.auto_record === "fullscreen" ? "anything fullscreen)" : "any fullscreen game Archy recognises)"), "")]),
      ...hits.map((a) => item(a.title, `${a.exe}${listed(a.exe) ? " · on your games list" : ""}`, a.exe)),
      ...(hits.length ? [] : [el("p", { class: "sub", style: "margin:6px 10px", text: apps.length ? "No match." : "No other apps are open." })]));
  };
  find.addEventListener("input", fill);
  fill();
  menu.replaceChildren(el("div", { class: "game-menu-head", text: "Whole screen" }), ...screens, el("div", { class: "game-menu-head", text: "Or record one game" }), find, list);
}
$("#game-btn").addEventListener("click", openGameMenu);
// ---------- capture method ----------
const CAPTURE_METHODS = [
  ["auto", "Auto (recommended)", "Desktop Duplication for exclusive-fullscreen games (keeps the mouse cursor, works with Minecraft), Windows capture for everything else."],
  ["duplication", "Desktop Duplication", "Records the screen the game is on. Best for exclusive fullscreen and games that show a frozen or black picture with Windows capture. The cursor is drawn in."],
  ["windows", "Windows capture only", "Records just the game's window. Best for windowed and borderless games. In exclusive fullscreen the cursor can vanish on Windows 11 24H2+."],
];
const captureLabel = () => `Capture: ${({ auto: "Auto", duplication: "Duplication", windows: "Windows" })[settings?.capture_method] || "Auto"}`;
function closeCaptureMenu() {
  $("#capture-menu").hidden = true;
  $("#capture-btn").setAttribute("aria-expanded", "false");
}
function openCaptureMenu() {
  const menu = $("#capture-menu");
  if (!menu.hidden) { closeCaptureMenu(); return; }
  const cur = settings.capture_method || "auto";
  menu.replaceChildren(el("div", { class: "game-menu-head", text: "How the game is captured" }),
    ...CAPTURE_METHODS.map(([id, name, desc]) => el("button", {
      class: "game-item", role: "menuitemradio", "aria-checked": String(cur === id),
      onclick: () => { closeCaptureMenu(); save({ capture_method: id }, `Capture: ${name}`); },
    }, el("b", { text: name }), el("span", { text: desc }))),
    el("label", { class: "game-item", style: "flex-direction:row;gap:8px;align-items:center;cursor:pointer" },
      el("input", { type: "checkbox", checked: settings.capture_cursor !== false,
        onchange: (e) => save({ capture_cursor: e.target.checked }, e.target.checked ? "Cursor is drawn in Duplication clips" : "Cursor hidden in Duplication clips") }),
      el("span", { text: "Show mouse cursor (Desktop Duplication)" })),
    el("label", { class: "game-item", style: "flex-direction:column;gap:2px;align-items:flex-start;cursor:pointer" },
      el("span", { style: "display:flex;gap:8px;align-items:center" },
        el("input", { type: "checkbox", checked: settings.capture_smooth !== false,
          onchange: (e) => save({ capture_smooth: e.target.checked }, e.target.checked ? "Smooth Duplication on" : "Smooth Duplication off") }),
        el("b", { text: "Smooth motion (Desktop Duplication)" })),
      el("span", { text: "Keeps exactly one frame per clip frame, in step with the recorder. Fixes small stutters on 120/144/165 Hz screens and busy GPUs. Turn off only if a game just above your clip fps looks worse." })));
  menu.hidden = false;
  $("#capture-btn").setAttribute("aria-expanded", "true");
  $("#capture-btn").textContent = captureLabel();
}
$("#capture-btn").addEventListener("click", openCaptureMenu);
document.addEventListener("click", (e) => {
  if (!e.target.closest(".pick-game")) { closeGameMenu(); closeCaptureMenu(); }
  else if (!e.target.closest("#capture-btn, #capture-menu")) closeCaptureMenu();
  else if (!e.target.closest("#game-btn, #game-menu")) closeGameMenu();
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!$("#game-menu").hidden) closeGameMenu();
  if (!$("#capture-menu").hidden) closeCaptureMenu();
});

// ---------- clips ----------
const MB = (b) => (b / 1e6).toFixed(b < 10e6 ? 1 : 0) + " MB";
function when(ms) { return Clips.relTime(Date.now(), ms); }
/// A time that keeps itself fresh ("5 min ago" becomes "6 min ago") and shows the exact date on hover.
const whenEl = (ms, cls = "") => el("time", { class: cls, "data-ts": String(ms), title: Clips.exactTime(ms), text: when(ms) });
setInterval(() => document.querySelectorAll("time[data-ts]").forEach((t) => { const w = when(+t.dataset.ts); if (t.textContent !== w) t.textContent = w; }), 30000);
/// What a clip is called on screen: the recorder's file name read as "Game · 12 Dec, 9:41 pm"; a name the user typed stays as typed.
const shownName = (c) => Clips.niceName(c.name);

// "NEW" marks clips saved since the Clips page was last opened; clicking one clears its mark.
const SEEN_KEY = "archy.clipsSeen", SORT_KEY = "archy.clipSort";
let newSince = Infinity;
const seenNow = new Set();
const isNew = (c) => c.modified > newSince && !seenNow.has(c.path);
function markSeen() {
  let prev = 0; try { prev = Number(localStorage.getItem(SEEN_KEY)) || 0; } catch { /* storage off: nothing is marked */ }
  newSince = prev || Infinity;
  try { localStorage.setItem(SEEN_KEY, String(Date.now())); } catch { /* ignore */ }
}
const SORTS = [["new", "Newest first"], ["old", "Oldest first"], ["name", "Name"], ["game", "Game"], ["big", "Largest"]];
let sortBy = (() => { try { const v = localStorage.getItem(SORT_KEY); return SORTS.some(([k]) => k === v) ? v : "new"; } catch { return "new"; } })();
const SORT_FN = {
  new: (a, b) => b.modified - a.modified, old: (a, b) => a.modified - b.modified,
  name: (a, b) => shownName(a).localeCompare(shownName(b), undefined, { numeric: true }),
  game: (a, b) => gameOf(a).localeCompare(gameOf(b)) || b.modified - a.modified, big: (a, b) => b.bytes - a.bytes,
};
/// Section title a clip sits under for the current sort ("" = no sections).
const sectionOf = (c) => (sortBy === "new" || sortBy === "old" ? Clips.dayGroup(Date.now(), c.modified) : sortBy === "game" ? gameOf(c) : "");

let clipsSig = "";
/// Reloads the list; re-renders only when it really changed (keeps thumbnails and hover state). Returns true if changed.
async function loadClips() {
  let next; try { next = await invoke("list_clips"); } catch { next = []; }
  const sig = next.map((c) => `${c.path}|${c.bytes}|${c.modified}`).join("\n");
  if (sig === clipsSig) return false;
  clipsSig = sig; clips = next;
  renderClips();
  return true;
}

/// "Roblox 2026-10-11 09-29-33 (edit)" -> "Roblox".
const gameOf = (c) => c.name.replace(/\s+\d{4}-\d\d-\d\d.*$/, "") || "Other";
let search = "";

function renderFilters() {
  const todayStr = new Date().toDateString();
  const counts = new Map();
  for (const c of clips) counts.set(gameOf(c), (counts.get(gameOf(c)) || 0) + 1);
  const lib = [
    ["all", "All clips", clips.length, ico("library", 16)],
    ["starred", "Starred", clips.filter((c) => stars.has(c.path)).length, ico("star", 16)]];
  const games = [...counts].map(([g, n]) => [`game:${g}`, g, n]);
  if (![...lib, ...games].some(([v]) => v === filter)) filter = "all";
  const key = [...lib, ...games].map(([v, , n]) => v + n).join("|") + "#" + filter;
  const box = $("#clip-filters");
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  const nav = (v, label, n, icon) => el("button", {
    class: "nav", "aria-pressed": String(v === filter),
    onclick: () => { filter = v; renderClips(); },
  }, icon, el("span", { text: label }), el("span", { class: "n", text: String(n) }));
  box.replaceChildren(
    el("div", { class: "grp first", text: "Library" }),
    ...lib.map(([v, l, n, i]) => nav(v, l, n, i)),
    el("div", { class: "grp", text: "Games" }),
    ...games.map(([v, l, n]) => nav(v, l, n, gameIco(l))));
}

// A letter in an accent-coloured outline (transparent inside).
function gameIco(name) {
  return el("i", { class: "gmono", text: (name.trim()[0] || "?").toUpperCase(), "aria-hidden": "true" });
}

/// Clip cards by clip + size + featured, reused across renders.
let cardCache = new Map();

function renderClips() {
  const grid = $("#clips");
  const q = search.trim().toLowerCase();
  const shown = clips.filter((c) =>
    (filter === "all" || (filter === "starred" ? stars.has(c.path) : gameOf(c) === filter.slice(5)))
    && (!q || c.name.toLowerCase().includes(q) || shownName(c).toLowerCase().includes(q))).sort(SORT_FN[sortBy]);
  const total = clips.reduce((n, c) => n + c.bytes, 0);
  $("#clips-ft").textContent = `${clips.length} clip${clips.length === 1 ? "" : "s"} · ${(total / 1e9).toFixed(1)} GB · everything stays on this PC`;
  renderFilters();
  const empty = $("#clips-empty");
  empty.hidden = shown.length > 0;
  const noClips = !clips.length;
  empty.querySelector(".t1").textContent = noClips ? "No clips yet" : "No clips here";
  empty.querySelector(".sub").textContent = noClips
    ? "While a game is open, press your save hotkey and the last seconds land here."
    : "Try another game or clear the search.";
  const lay = layoutNow();
  grid.classList.toggle("lg", lay === "lg");
  grid.classList.toggle("list", lay === "list");
  // Keep existing cards (and their loaded thumbnails) when nothing changed.
  const key = shown.map((c) => c.path + c.bytes + (isNew(c) ? "n" : "")).join("|") + (q || filter) + lay + sortBy;
  if (!shown.some((c) => c.path === selected)) selected = null;
  renderInspector();
  if (grid.dataset.key === key) return;
  grid.dataset.key = key;
  // Cards that are still the same clip are reused (moving a node keeps its
  // loaded thumbnail), so a new clip adds one card instead of rebuilding all.
  const next = new Map();
  let section = null;
  grid.replaceChildren(...shown.flatMap((c) => {
    const id = `${c.path}|${c.bytes}|${lay}|${isNew(c)}`;
    const card = cardCache.get(id) || (lay === "list" ? listRow(c) : thCard(c, undefined, true));
    card.classList.toggle("sel", c.path === selected);
    next.set(id, card);
    const sec = sectionOf(c);
    if (sec && sec !== section) { section = sec; return [el("div", { class: "sect", role: "heading", "aria-level": "3", text: sec }), card]; }
    return [card];
  }));
  cardCache = next;
}

function select(c) {
  selected = c.path;
  seenNow.add(c.path);
  document.querySelectorAll("#clips .tc, #clips .lrow").forEach((n) => { n.classList.toggle("sel", n.dataset.path === selected); if (n.dataset.path === selected) n.querySelector(".new-tag")?.remove(); });
  renderInspector();
}

const gIdx = (g) => { let h = 0; for (const ch of g) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return h % 8; };
const clipSub = (c) => el("span", { class: "sm" }, `${gameOf(c)} · `, whenEl(c.modified), ` · ${MB(c.bytes)}`);
const newTag = (c) => (isNew(c) ? el("span", { class: "new-tag", text: "NEW", title: "Saved since you last looked" }) : null);
function thumbBox(c, dur) {
  const g = GR[gIdx(gameOf(c))];
  const img = el("img", { alt: "", class: "thumb-img", decoding: "async" });
  if (c.kind === "shot") { img.src = fileSrc(c.path); img.onload = () => img.classList.add("ready"); }
  else { img.dataset.clip = c.path; thumbObserver.observe(img); }
  const pl = el("span", { class: "pl" }, el("i", {}, ico("play", 16)));
  return el("div", { class: "th" }, img, dur ? pl : null,
    dur ? el("span", { class: "dur", text: c.kind === "shot" ? "Screenshot" : MB(c.bytes) }) : null);
}
/// One design-lab card. `pick(c)` runs on click; default = select, double-click plays.
/// Optional "One-click play" (Settings > Clip Explorer, off by default): a single click plays videos.
const oneClick = (c, e) => uiPrefs.one_click_play === "on" && c.kind !== "shot" && !e.target.closest("input,button");
function thCard(c, pick, preview, home) {
  const act = () => (c.kind === "shot" ? viewShot(c) : play(c));
  const card = el("div", { class: "tc", tabindex: "0", "data-path": c.path,
    onclick: (e) => {
      if (home && oneClick(c, e)) return play(c);
      if (pick) return pick(c);
      select(c); if (oneClick(c, e)) play(c);
    },
    ondblclick: () => { if (!pick) act(); },
    onkeydown: (e) => { if (e.key === "Enter" && !e.target.closest("input,button")) (pick ? pick(c) : act()); },
    oncontextmenu: (e) => clipMenu(e, e.currentTarget, c) },
    starBtn(c), thumbBox(c, true),
    el("div", { class: "meta" }, renameable(el("b", { class: "clip-name", text: shownName(c) }), c), clipSub(c)), newTag(c));
  if (preview && c.kind !== "shot") hoverPreview(card, c);
  return card;
}
/// Hover preview: after a short pause a muted loop of the clip plays inside its thumbnail.
/// Nothing is loaded until then, one video at a time, and it is torn down on leave.
/// Window-only, so the recorder is never touched. Off in Settings > Appearance or with Motion: None.
let pvLive = null, pvTimer = 0;
function stopPreview() {
  clearTimeout(pvTimer);
  if (pvLive) { pvLive.v.removeAttribute("src"); pvLive.v.load(); pvLive.v.remove(); pvLive.card.classList.remove("previewing"); pvLive = null; }
}
function hoverPreview(card, c) {
  card.addEventListener("pointerenter", () => {
    if (uiPrefs.hover_preview !== "on" || document.documentElement.dataset.motion === "reduce") return;
    stopPreview();
    pvTimer = setTimeout(() => {
      const th = card.querySelector(".th"); if (!th) return;
      const v = el("video", { class: "pv-vid", muted: "", loop: "", playsinline: "", preload: "auto", "aria-hidden": "true", tabindex: "-1" });
      v.muted = true; v.disablePictureInPicture = true;
      v.addEventListener("loadedmetadata", () => { if (v.duration > 6) v.currentTime = v.duration * 0.3; });
      v.addEventListener("playing", () => card.classList.add("previewing"), { once: true });
      v.src = fileSrc(c.path);
      th.prepend(v); pvLive = { v, card };
      v.play().catch(stopPreview);
    }, 380);
  });
  card.addEventListener("pointerleave", stopPreview);
  card.addEventListener("click", stopPreview);
}
function listRow(c) {
  const s = starBtn(c); s.classList.add("inl");
  const row = el("div", { class: "lrow", tabindex: "0", "data-path": c.path,
    onclick: (e) => { select(c); if (oneClick(c, e)) play(c); }, ondblclick: () => (c.kind === "shot" ? viewShot(c) : play(c)),
    oncontextmenu: (e) => clipMenu(e, e.currentTarget, c) },
    s, thumbBox(c, false), el("span", { class: "nm" }, renameable(el("b", { class: "clip-name", text: shownName(c) }), c), newTag(c)),
    el("span", { class: "mono", text: c.kind === "shot" ? "Shot" : "Clip" }),
    whenEl(c.modified, "sm"),
    el("span", { class: "mono", text: MB(c.bytes) }));
  if (c.kind !== "shot") hoverPreview(row, c);
  return row;
}

const starBtn = (c) => el("button", { class: "star" + (stars.has(c.path) ? " on" : ""), "data-path": c.path, title: "Star", "aria-label": `Star ${c.name}`,
  onclick: (e) => { e.stopPropagation(); toggleStar(c); } }, svgEl("M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z", true));

/// Right panel on the Clips page: details and every action for the selected clip.
let inspectedKey = "";
function renderInspector() {
  const box = $("#clip-inspector");
  const c = clips.find((x) => x.path === selected);
  const key = c ? c.path + c.bytes + stars.has(c.path) : "";
  if (key === inspectedKey) return;
  inspectedKey = key;
  if (!c) { box.replaceChildren(el("div", { class: "empty" }, ico("clips"), el("div", { class: "sub", text: "Select a clip to see its details." }))); return; }
  const isShot = c.kind === "shot";
  const g = GR[gIdx(gameOf(c))];
  const thumb = thumbBox(c, false);
  thumb.style.borderRadius = "10px";
  const fb = (text, icon, fn, cls = "btn") => el("button", { class: cls, onclick: fn }, ico(icon), el("span", { text }));
  const on = stars.has(c.path);
  const starB = fb("", "star", () => { toggleStar(c); syncStarB(); });
  const syncStarB = () => {
    const now = stars.has(c.path);
    starB.querySelector("span").textContent = now ? "Starred · shows on Home" : "Star to show on Home";
    starB.title = now ? "Click to unstar" : "Click to star";
    starB.setAttribute("aria-pressed", String(now));
    starB.classList.toggle("on", now);
  };
  syncStarB();
  const kv = (k, v) => [el("span", { text: k }), el("span", { text: v })];
  const compress = fb("Compress", "compress", () => compressDialog(c));
  if (c.bytes < MIN_MB * 1e6) { compress.disabled = true; compress.title = "This clip is already under 10 MB, so there is nothing to shrink"; }
  box.replaceChildren(
    thumb,
    el("div", { class: "t2", text: shownName(c), title: c.name }),
    el("div", { class: "kv" }, ...kv("Game", gameOf(c)), ...kv("Format", (c.path.split(".").pop() || "").toUpperCase()), ...kv("Size", MB(c.bytes)), ...kv("Saved", when(c.modified))),
    isShot ? null : fb("Open in editor", "scissors", () => openEditor(c), "btn primary"),
    starB,
    fb("Copy to clipboard", "share", async () => { try { await invoke("copy_clip", { path: c.path }); toast("Copied. Paste it into Discord or any chat"); } catch (e) { toast(String(e)); } }),
    isShot ? null : fb("Quick crop", "crop", () => cropDialog(c)),
    isShot ? null : compress,
    fb("Show in folder", "folder", () => invoke("reveal_clip", { path: c.path }).catch((e) => toast(String(e)))),
    fb("Delete", "trash", () => deleteClip(c), "btn del"),
    isShot ? null : fb("Repair clip", "wrench", () => repairClip(c)));
}

const openFolder = () => invoke("open_clips_folder").catch((e) => toast(String(e)));
const searchBox = (ph, oninput, label) => {
  const i = el("input", { type: "search", placeholder: ph, "aria-label": label || ph, oninput });
  return el("label", { class: "search" }, ico("search"), i);
};
const folderBtn = () => el("button", { class: "btn", onclick: openFolder }, ico("folder"), el("span", { text: "Open folder" }));

/// Home click: pulse the card, switch to Clips, then select, scroll to and flash that exact clip.
let revealing = false;
async function revealInClips(c, from) {
  if (revealing) return;
  revealing = true;
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (from && !reduce) { from.classList.add("launch"); await new Promise((r) => setTimeout(r, 360)); }
  filter = "all"; search = ""; $("#clip-search").value = "";
  selected = c.path;
  show("clips");
  await loadClips();
  select(c);
  const card = [...document.querySelectorAll("#clips .tc, #clips .lrow")].find((n) => n.dataset.path === c.path);
  if (card) { card.scrollIntoView({ block: "center", behavior: reduce ? "auto" : "smooth" }); card.classList.add("flash"); setTimeout(() => card.classList.remove("flash"), 2200); }
  if (from) from.classList.remove("launch");
  revealing = false;
}

/// Home: only starred clips. Newest is the hero, the rest sit on shelves by game.
let homeQ = "";
function renderHome() {
  const box = $("#home-body");
  const all = clips.filter((c) => stars.has(c.path) && c.kind !== "shot").sort((a, b) => b.modified - a.modified);
  const list = all.filter((c) => !homeQ || c.name.toLowerCase().includes(homeQ));
  const head = el("div", { class: "hd" }, el("h1", { text: "Latest starred" }),
    el("div", { class: "tools" }, searchBox("Search starred", (e) => { homeQ = e.target.value.trim().toLowerCase(); renderHome(); $("#home-body input")?.focus(); }), folderBtn()));
  if (homeQ) head.querySelector("input").value = homeQ;
  let body;
  if (!list.length) {
    body = el("div", { class: "empty" }, ico("star", 30), el("div", { class: "t1", text: all.length ? "No starred clips match" : "No starred clips yet" }),
      el("div", { class: "sub", text: all.length ? "Try another word." : "Star a clip in Clips and it shows up here. Home only shows the ones you starred." }),
      all.length ? null : el("button", { class: "btn pri primary", onclick: () => show("clips") }, ico("clips"), el("span", { text: "Go to Clips" })));
  } else {
    const h = list[0], g = GR[gIdx(gameOf(h))];
    const img = el("img", { alt: "", decoding: "async" });
    img.dataset.clip = h.path; thumbObserver.observe(img);
    const hs = starBtn(h); hs.classList.add("inl");
    const hero = el("div", { class: "hero" }, img,
      el("div", { class: "in" },
        el("span", { class: "chip on", text: "★ Latest" }),
        el("div", { class: "ttl", text: h.name }),
        el("div", { class: "hm", text: `${gameOf(h)} · ${MB(h.bytes)} · ${when(h.modified)}` }),
        el("div", { class: "btns" },
          el("button", { class: "btn pri primary", onclick: () => revealInClips(h, hero) }, ico("clips"), el("span", { text: "Show in Clips" })),
          el("button", { class: "btn", onclick: () => play(h) }, ico("play"), el("span", { text: "Play" })),
          el("button", { class: "btn edit", onclick: () => openEditor(h) }, ico("scissors"), el("span", { text: "Edit" })),
          hs)));
    const by = new Map();
    for (const c of list) { const k = gameOf(c); if (!by.has(k)) by.set(k, []); by.get(k).push(c); }
    const shelves = [...by].map(([k, cs]) => el("div", { class: "shelf" },
      el("h3", {}, el("span", { text: k }), el("span", { class: "sm", text: `${cs.length} starred` })),
      el("div", { class: "row2" }, ...cs.map((c) => { const card = thCard(c, () => revealInClips(c, card), true, true); return card; }))));
    body = el("div", {}, hero, ...shelves);
  }
  box.replaceChildren(...[el("div", { class: "HM" }, head, body)]);
}

/// Editor empty page: last three clips as quick picks.
function renderEdRecent() {
  const recent = clips.filter((c) => c.kind !== "shot").slice(0, 3);
  $("#ed-recent").hidden = !recent.length;
  $("#ed-recent-row").replaceChildren(...recent.map((c) => thCard(c, (x) => openEditor(x), true)));
}

/// Editor page actions: pick from the library (popup) or any mp4 on disk.
function openPicker() {
  const box = $("#picker");
  const close = () => { box.hidden = true; box.replaceChildren(); document.removeEventListener("keydown", onKey); };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", onKey);
  const vids = clips.filter((c) => c.kind !== "shot");
  const grid = el("div", { class: "mgrid" });
  const fill = (q) => {
    const m = vids.filter((c) => (c.name + " " + shownName(c)).toLowerCase().includes(q.toLowerCase()));
    grid.replaceChildren(...(m.length ? m.map((c) => thCard(c, (x) => { close(); openEditor(x); }, true)) : [el("p", { class: "sm", text: "No clips match." })]));
  };
  const inp = el("input", { type: "search", placeholder: "Search your clips", "aria-label": "Search your clips", oninput: (e) => fill(e.target.value) });
  const browse = el("button", { class: "btn", onclick: () => { close(); $("#ed-browse").click(); } }, el("span", { text: "Browse files…" }));
  box.replaceChildren(
    el("div", { class: "modal" },
      el("div", { class: "mbk", "data-close": "1", onclick: close }),
      el("div", { class: "mbox", role: "dialog", "aria-modal": "true", "aria-label": "Choose a clip to edit" },
        el("div", { class: "mh" },
          el("div", {}, el("span", { class: "t2", text: "Choose a clip to edit" }), el("span", { class: "sm", text: `From your library · ${vids.length} clips` })),
          el("button", { class: "btn ghost", "aria-label": "Close", onclick: close }, ico("x"))),
        el("div", { class: "mtools" }, el("label", { class: "search" }, ico("search"), inp)),
        grid,
        el("div", { class: "mf" }, el("span", { class: "sm", text: "Clip in another folder? Drop an .mp4 anywhere in this window, or" }), browse))));
  fill("");
  box.hidden = false;
  inp.focus();
}
$("#ed-pick-lib").addEventListener("click", async () => { if (!clips.length) await loadClips(); openPicker(); });
$("#ed-browse").addEventListener("click", async () => {
  try {
    const path = await invoke("pick_video");
    if (path) openEditor({ path, name: path.split(/[\\/]/).pop().replace(/\.[^.]+$/, "") });
  } catch (e) { toast(String(e)); }
});
(() => {
  const sel = $("#clip-sort");
  sel.replaceChildren(...SORTS.map(([v, t]) => el("option", { value: v, text: t })));
  sel.value = sortBy;
  sel.addEventListener("change", () => { sortBy = sel.value; try { localStorage.setItem(SORT_KEY, sortBy); } catch { /* ignore */ } renderClips(); });
})();
$("#clip-search").addEventListener("input", (e) => { search = e.target.value; renderClips(); });

/// A screenshot in the library: the picture is its own thumbnail.
const ICON_D = {'wrench': 'M14.5 6.5a4 4 0 0 1 5-3l-2.7 2.7 1 2 2 1L22 6.7a4 4 0 0 1-5.3 4.6L8 20a2.1 2.1 0 0 1-3-3l8.7-8.7a4 4 0 0 1 .8-1.8z', 'crop': 'M7 4H4v16h3M17 4h3v16h-3M8 12h8M10 10l-2 2 2 2M14 10l2 2-2 2', 'copy': 'M9 9h10v10H9zM5 15V5h10', 'edit': 'M6 6a2.5 2.5 0 1 0 0 .01M6 18a2.5 2.5 0 1 0 0 .01M8 7.5L20 18M8 16.5L20 6',
  'pencil': 'M4 20h4L19 9l-4-4L4 16zM13 7l4 4', 'gif': 'M4 5h16v14H4zM8 15l3-4 3 3 2-2 2 3', 'folder': 'M3 7h6l2 2h10v10H3z', 'trash': 'M5 7h14M9 7V4h6v3M7 7l1 13h8l1-13', 'discord': 'M12 4v11M7 10l5 5 5-5M5 20h14', 'compress': 'M12 4v11M7 10l5 5 5-5M5 20h14', 'rename': 'M9 4h6M9 20h6M12 4v16M16 9h4v6h-4', 'star': 'M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9z'};
// Turns a text button into icon + label; CSS shows one of them (Appearance > Clip buttons).
function iconize(btn, key) {
  const t = btn.textContent;
  btn.textContent = "";
  btn.append(svgEl(ICON_D[key]), el("span", { class: "lbl", text: t }));
  if (!btn.title) btn.title = t;
  if (!btn.getAttribute("aria-label")) btn.setAttribute("aria-label", t);
  return btn;
}
/// Inline rename: swaps `nameEl` for a text box. Enter saves, Escape cancels, blur saves.
/// `done(newClip)` runs after a successful rename (default: reload the library).
function startRename(nameEl, c, done) {
  if (nameEl.querySelector("input")) return;
  const input = el("input", { class: "rename-input", value: c.name, "aria-label": "Clip name", maxlength: "150", spellcheck: "false" });
  const old = nameEl.textContent;
  nameEl.replaceChildren(input);
  input.focus(); input.select();
  let busy = false;
  const cancel = () => { nameEl.textContent = old; };
  const save = async () => {
    if (busy) return;
    const name = input.value.trim();
    if (name === c.name) return cancel();
    busy = true;
    try {
      const path = await invoke("rename_clip", { path: c.path, name });
      const n = { ...c, path, name: path.split(/[\\/]/).pop().replace(/\.[^.]+$/, "") };
      toast("Renamed");
      nameEl.textContent = n.name;
      (done || loadClips)(n);
    } catch (e) { toast(String(e)); busy = false; input.focus(); }
  };
  input.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") save();
    else if (e.key === "Escape") { busy = true; cancel(); }
  });
  input.addEventListener("blur", () => { if (!busy) save(); });
}
window.startRename = startRename;
// F2 renames the clip card under the keyboard focus or mouse.
document.addEventListener("keydown", (e) => {
  if (e.key !== "F2" || e.target.closest?.("input,textarea")) return;
  const card = document.querySelector(".tc:focus-within, .tc:hover, .lrow:hover");
  card?.querySelector(".clip-name")?.dispatchEvent(new Event("rename"));
});
function renameable(nameEl, c) {
  nameEl.classList.add("renameable");
  nameEl.title = `${c.name} · double-click or F2 to rename`;
  nameEl.addEventListener("dblclick", () => startRename(nameEl, c));
  nameEl.addEventListener("rename", () => startRename(nameEl, c));
  return nameEl;
}

// Right-click a clip: Rename / Edit / Show in folder. One menu, closed by any click or Esc.
let ctxMenu = null;
function closeCtx() { ctxMenu?.remove(); ctxMenu = null; }
document.addEventListener("click", closeCtx);
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeCtx(); });
window.addEventListener("blur", closeCtx);
/// Sends a clip to the Recycle Bin (recoverable from there).
/// Makes a repaired COPY of a damaged clip (the original is never touched) and says what came back.
async function repairClip(c) {
  toast(`Repairing ${c.name}: a copy is being made, the original stays as it is`);
  try {
    const r = await invoke("repair_clip", { path: c.path });
    toast(r.audio_only
      ? "Only the sound could be saved: it is back under a black picture, as a new copy"
      : r.mixed_everything
        ? "Repaired. This clip had no Everything track, so one was built from its game/Discord/app sound. A microphone that was never recorded can't be brought back"
        : "Repaired: the new copy is next to the original");
    loadClips();
  } catch (x) { toast(String(x)); }
}
/// The editor could not open a clip: ask whether to rebuild it, then open the repaired copy.
window.repairClipOffer = (c) => askConfirm("This clip won't open", `${c.name} may be damaged. Archy can make a repaired copy next to it; the original is never changed.`, "Repair it", async () => {
  toast(`Repairing ${c.name}: a copy is being made, the original stays as it is`);
  try {
    const r = await invoke("repair_clip", { path: c.path });
    loadClips();
    toast(r.audio_only ? "Only the sound could be saved, under a black picture. Opening the copy" : "Repaired. Opening the copy");
    window.openEditor({ path: r.path, name: c.name + " (repaired)" }, { noRepairOffer: true });
  } catch (x) { toast(String(x)); }
});
/// The editor found a clip with no Everything track: offer to build one in a repaired copy and open it.
window.repairAudioOffer = (c) => askConfirm("Build the Everything track?", `${c.name} has no single track holding all the sound. Archy can make a copy next to it with one built from the game, Discord and app sound. The original is never changed. A microphone that was never recorded can't be brought back.`, "Make the copy", async () => {
  toast(`Rebuilding the sound of ${c.name}: a copy is being made`);
  try {
    const r = await invoke("repair_clip", { path: c.path });
    loadClips();
    toast(r.mixed_everything ? "Done. Opening the copy with its Everything track" : "Done. Opening the copy");
    window.openEditor({ path: r.path, name: c.name + " (repaired)" }, { noRepairOffer: true });
  } catch (x) { toast(String(x)); }
});
async function deleteClip(c) {
  try { await invoke("recycle_clip", { path: c.path }); toast(`Deleted ${c.name}. It is in the Recycle Bin`); loadClips(); } catch (x) { toast(String(x)); }
}
// Delete key on the clip under the mouse or keyboard focus.
document.addEventListener("keydown", (e) => {
  if (e.key !== "Delete" || e.target.closest?.("input,textarea,select") || window.editorOpen?.()) return;
  const card = document.querySelector(".tc:focus-within, .tc:hover, .lrow:hover, .lrow:focus-within");
  const c = card && clips.find((x) => x.path === card.dataset.path);
  if (c) { e.preventDefault(); deleteClip(c); }
});
function clipMenu(e, card, c) {
  e.preventDefault();
  closeCtx();
  const item = (icon, text, fn) => { const b = el("button", { class: "ctx-item", role: "menuitem", onclick: () => { closeCtx(); fn(); } }, svgEl(ICON_D[icon]), el("span", { text })); return b; };
  const nameEl = card.querySelector(".clip-name");
  ctxMenu = el("div", { class: "ctx-menu", role: "menu" },
    item("rename", "Rename", () => nameEl?.dispatchEvent(new Event("rename"))),
    c.kind === "shot" ? null : item("edit", "Edit", () => openEditor(c)),
    c.kind === "shot" ? null : item("crop", "Quick crop", () => cropDialog(c)),
    item("folder", "Show in folder", () => invoke("reveal_clip", { path: c.path }).catch((x) => toast(String(x)))),
    item("star", stars.has(c.path) ? "Unstar" : "Star", () => toggleStar(c)),
    c.kind === "shot" ? null : item("wrench", "Repair clip (makes a copy)", () => repairClip(c)),
    (() => { const b = item("trash", "Delete (Recycle Bin)", () => deleteClip(c)); b.classList.add("danger"); return b; })());
  document.body.append(ctxMenu);
  const r = ctxMenu.getBoundingClientRect();
  ctxMenu.style.left = Math.max(4, Math.min(e.clientX, innerWidth - r.width - 4)) + "px";
  ctxMenu.style.top = Math.max(4, Math.min(e.clientY, innerHeight - r.height - 4)) + "px";
  ctxMenu.querySelector("button").focus();
}
/// Shows a screenshot full size; a click or Escape closes it.
function viewShot(c) {
  const close = () => { box.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  const box = el("div", { class: "shot-view", role: "dialog", "aria-label": c.name, onclick: close },
    el("img", { src: fileSrc(c.path), alt: c.name }));
  document.addEventListener("keydown", onKey);
  document.body.append(box);
}


const MIN_MB = 10, MAX_MB = 10000;
/** Fmt a size in MB as "850 MB" or "1.5 GB". */
const sizeLbl = (mb) => (mb >= 1000 ? `${+(mb / 1000).toFixed(2)} GB` : `${Math.round(mb)} MB`);

function compressButton(c) {
  const small = c.bytes < MIN_MB * 1e6;
  const b = iconize(el("button", { class: "btn compress", text: "Custom size", title: small ? "This clip is already under 10 MB, so there is nothing to shrink" : "Shrink this clip to a size you pick (10 MB up to the clip's own size) and copy it" }), "compress");
  if (small) b.disabled = true;
  else b.addEventListener("click", () => compressDialog(c));
  return b;
}

/** The shared compressor dialog: size slider (log scale, 10 MB to min(10 GB, clip)), exact entry, progress, cancel. */
function compressDialog(c, onDone) {
  $("#cmp-back")?.remove();
  const maxMB = Math.max(MIN_MB, Math.min(MAX_MB, Math.floor(c.bytes / 1e6)));
  const toPos = (mb) => Math.round(1000 * Math.log(mb / MIN_MB) / Math.log(maxMB / MIN_MB || 1));
  const fromPos = (p) => MIN_MB * Math.pow(maxMB / MIN_MB, p / 1000);
  let mb = Math.min(maxMB, Math.max(MIN_MB, settings.compress_mb || 100));
  const range = el("input", { type: "range", min: 0, max: 1000, step: 1, value: toPos(mb), "aria-label": "Target size" });
  const num = el("input", { type: "number", class: "cmp-num", min: 0, step: "any", "aria-label": "Exact size" });
  const unit = el("select", { class: "cmp-unit", "aria-label": "Unit" }, el("option", { value: "MB", text: "MB" }), el("option", { value: "GB", text: "GB" }));
  const msg = el("p", { class: "sub cmp-msg" });
  const fill = el("div", { class: "cmp-fill" });
  const bar = el("div", { class: "cmp-bar", hidden: "" }, fill);
  const show = () => {
    const gb = unit.value === "GB";
    num.value = String(+(gb ? mb / 1000 : mb).toFixed(gb ? 2 : 0));
    range.value = toPos(mb);
    range.style.setProperty("--fill", range.value / 10 + "%");
  };
  const setMB = (v, typed) => {
    msg.textContent = "";
    if (!Number.isFinite(v)) v = mb;
    if (v < MIN_MB) { v = MIN_MB; if (typed) msg.textContent = "The smallest target is 10 MB."; }
    if (v > maxMB) { v = maxMB; if (typed) msg.textContent = `Can't be bigger than this clip (${sizeLbl(maxMB)}), so it was lowered.`; }
    mb = v; show();
  };
  range.addEventListener("input", () => { mb = Math.round(fromPos(+range.value)); msg.textContent = ""; show(); });
  num.addEventListener("change", () => setMB(parseFloat(num.value) * (unit.value === "GB" ? 1000 : 1), true));
  unit.addEventListener("change", show);
  if (maxMB >= 1000) unit.value = mb >= 1000 ? "GB" : "MB";
  const close = () => back.remove();
  const go = el("button", { class: "btn primary", text: "Compress and copy" });
  const cancel = el("button", { class: "btn", text: "Close", onclick: close });
  let running = false, off = null;
  go.addEventListener("click", async () => {
    running = true; go.disabled = true; range.disabled = num.disabled = unit.disabled = true;
    cancel.textContent = "Cancel"; bar.hidden = false; fill.style.width = "0%"; msg.textContent = "Compressing… this can take a while for long clips.";
    off = await tauri.event.listen("export-progress", (e) => { fill.style.width = Math.round(e.payload * 100) + "%"; });
    try {
      await invoke("compress_clip", { path: c.path, targetMb: mb, copy: true });
      toast("Compressed copy saved and copied"); loadClips(); onDone?.(); close();
    } catch (e) {
      running = false; go.disabled = false; range.disabled = num.disabled = unit.disabled = false;
      cancel.textContent = "Close"; bar.hidden = true;
      msg.textContent = String(e) === "cancelled" ? "Cancelled." : "Failed: " + e;
    } finally { off?.(); }
  });
  cancel.addEventListener("click", () => { if (running) invoke("cancel_export").catch(() => {}); });
  const box = el("div", { class: "upd-box cmp-box", role: "dialog", "aria-modal": "true", "aria-label": "Custom size" },
    el("div", { class: "upd-top" }, el("h3", { text: "Custom size" }), el("span", { class: "sub", text: `${c.name} is ${sizeLbl(c.bytes / 1e6)}` })),
    el("div", { class: "upd-body" },
      el("p", { text: "How big should the copy be? Smaller means lower quality. All audio tracks are kept." }),
      range,
      el("div", { class: "cmp-row" }, num, unit, el("span", { class: "sub", text: `${sizeLbl(MIN_MB)} to ${sizeLbl(maxMB)}` })),
      msg, bar),
    el("div", { class: "upd-actions" }, cancel, go));
  const back = el("div", { class: "upd-back", id: "cmp-back" }, box);
  back.addEventListener("click", (e) => { if (e.target === back && !running) close(); });
  back.addEventListener("keydown", (e) => { if (e.key === "Escape" && !running) close(); });
  document.body.append(back);
  show();
  range.focus();
}

const CROP_STRIP = 12;                 // pictures behind the crop handles
const CROP_LASTS = [15, 30, 60];       // "Last N s" shortcuts
/** Quick crop: keep one part of a clip and save it as a new file, without opening the editor. */
function cropDialog(c) {
  $("#crop-back")?.remove();
  let duration = 0, cut = { start: 0, end: 0 }, running = false, stopping = false, off = null, closed = false;
  const video = el("video", { class: "crop-video", src: fileSrc(c.path), preload: "auto", playsinline: true });
  const playB = el("button", { class: "btn crop-play", title: "Play the part you keep (Space)", onclick: () => toggle() });
  const handle = (edge, label) => el("div", { class: "crop-h " + edge, role: "slider", tabindex: 0, "data-edge": edge, "aria-label": label, "aria-valuemin": 0 });
  const hs = { start: handle("start", "Start"), end: handle("end", "End") };
  const pics = el("img", { class: "crop-pics", alt: "", draggable: "false", hidden: true });
  const shadeL = el("div", { class: "crop-shade l" }), shadeR = el("div", { class: "crop-shade r" });
  const keep = el("div", { class: "crop-keep" }), head = el("div", { class: "crop-head" });
  const strip = el("div", { class: "crop-strip" }, pics, shadeL, shadeR, keep, head, hs.start, hs.end);
  const timeBox = (edge, label) => el("input", { class: "cmp-num", type: "text", inputmode: "decimal", spellcheck: "false", "aria-label": label,
    onchange: (e) => {
      const t = Clips.parseCut(e.target.value);
      if (Number.isNaN(t)) { show(); msg.textContent = "Type a time like 1:05.4"; return; }
      move(edge, t);
    } });
  const boxes = { start: timeBox("start", "Start time"), end: timeBox("end", "End time") };
  const hereB = (edge, text) => el("button", { class: "btn", text, title: `Use the moment on screen as the ${edge}`, onclick: () => move(edge, video.currentTime, false) });
  const here = [hereB("start", "Start here"), hereB("end", "End here")];
  const len = el("span", { class: "crop-len" });
  const lasts = CROP_LASTS.map((n) => el("button", { class: "chip", "data-last": n, text: `Last ${n} s`, onclick: () => setCut({ start: duration - n, end: duration }, duration - n) }));
  const allB = el("button", { class: "chip", text: "Whole clip", onclick: () => setCut({ start: 0, end: duration }, 0) });
  const msg = el("p", { class: "sub cmp-msg", role: "status", text: "Reading the clip…" });
  const fill = el("div", { class: "cmp-fill" }), bar = el("div", { class: "cmp-bar", hidden: true }, fill);
  const go = el("button", { class: "btn primary", text: "Save and copy" });
  const cancel = el("button", { class: "btn", text: "Close" });
  const controls = [playB, ...Object.values(boxes), ...here, ...lasts, allB];

  const whole = () => cut.start < 0.05 && cut.end > duration - 0.05;
  const pct = (s) => (duration ? (100 * s) / duration : 0) + "%";
  const showHead = () => { head.style.left = pct(Math.min(duration, video.currentTime || 0)); };
  function show() {
    for (const e of ["start", "end"]) {
      hs[e].style.left = pct(cut[e]);
      hs[e].setAttribute("aria-valuemax", duration.toFixed(1));
      hs[e].setAttribute("aria-valuenow", cut[e].toFixed(1));
      hs[e].setAttribute("aria-valuetext", Clips.fmtCut(cut[e]));
      boxes[e].value = Clips.fmtCut(cut[e]);
    }
    shadeL.style.width = keep.style.left = pct(cut.start);
    shadeR.style.width = keep.style.right = pct(duration - cut.end);
    len.textContent = `Keeps ${Clips.fmtCut(cut.end - cut.start)} of ${Clips.fmtCut(duration)}`;
    allB.setAttribute("aria-pressed", String(whole()));
    for (const b of lasts) b.setAttribute("aria-pressed", String(!whole() && Math.abs(cut.end - duration) < 0.05 && Math.abs(cut.end - cut.start - b.dataset.last) < 0.05));
    go.disabled = running || !duration || whole();
    go.title = duration && whole() ? "Pick a shorter part first" : "";
    showHead();
  }
  function setCut(next, seek) {
    cut = next; msg.textContent = "";
    if (seek != null) { video.pause(); video.currentTime = seek; }
    show();
  }
  function move(edge, to, seek = true) {
    if (!duration || running) return;
    const next = Clips.moveCut(cut, edge, to, duration);
    setCut(next, seek ? next[edge] : null);
  }
  function toggle() {
    if (!duration || running) return;
    if (!video.paused) { video.pause(); return; }
    if (video.currentTime < cut.start - 0.05 || video.currentTime >= cut.end - 0.05) video.currentTime = cut.start;
    video.play().catch(() => { msg.textContent = "This clip can't be previewed, but it can still be cropped."; });
  }
  const syncPlay = () => { playB.replaceChildren(ico(video.paused ? "play" : "pause"), el("span", { text: video.paused ? "Play" : "Pause" })); };
  // The browser's own time events are too coarse to stop on the end; one frame loop runs only while playing.
  const tick = () => {
    if (closed || video.paused) return;
    if (video.currentTime >= cut.end) { video.pause(); video.currentTime = cut.end; }
    showHead();
    requestAnimationFrame(tick);
  };
  video.addEventListener("play", () => { syncPlay(); tick(); });
  video.addEventListener("pause", syncPlay);
  video.addEventListener("seeked", showHead);
  video.addEventListener("click", toggle);

  strip.addEventListener("pointerdown", (e) => {
    if (!duration || running || e.button) return;
    const edge = e.target.dataset.edge, box = strip.getBoundingClientRect();
    const at = (x) => Math.max(0, Math.min(1, (x - box.left) / box.width)) * duration;
    const grab = edge ? at(e.clientX) - cut[edge] : 0;           // the handle keeps its place under the pointer
    const drag = (ev) => { if (edge) move(edge, at(ev.clientX) - grab); else { video.pause(); video.currentTime = at(ev.clientX); showHead(); } };
    e.preventDefault();
    if (edge) hs[edge].focus(); else drag(e);
    strip.setPointerCapture(e.pointerId);
    const end = () => { strip.removeEventListener("pointermove", drag); strip.removeEventListener("pointerup", end); strip.removeEventListener("pointercancel", end); };
    strip.addEventListener("pointermove", drag); strip.addEventListener("pointerup", end); strip.addEventListener("pointercancel", end);
  });
  strip.addEventListener("keydown", (e) => {
    const edge = e.target.dataset.edge, step = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[e.key];
    if (!edge) return;
    if (step) move(edge, cut[edge] + step * (e.shiftKey ? 1 : 0.1));
    else if (e.key === "Home") move(edge, 0);
    else if (e.key === "End") move(edge, duration);
    else return;
    e.preventDefault();
  });

  const lock = (on) => { for (const n of controls) n.disabled = on; for (const h of Object.values(hs)) h.setAttribute("aria-disabled", String(on)); };
  const close = () => { closed = true; video.pause(); video.removeAttribute("src"); video.load(); back.remove(); };
  go.addEventListener("click", async () => {
    running = true; stopping = false; video.pause(); lock(true); show();
    cancel.textContent = "Cancel"; bar.hidden = false; fill.style.width = "0%"; msg.textContent = "Saving…";
    try {
      off = await tauri.event.listen("export-progress", (e) => {
        fill.style.width = Math.round(e.payload * 100) + "%";
        if (stopping) stop();                              // a Cancel pressed before the save had begun is forgotten by it: ask again
      });
      await invoke("quick_crop_clip", { path: c.path, start: cut.start, end: cut.end });
      toast("Cropped copy saved and copied. The original is still there"); loadClips(); close();
    } catch (e) {
      running = false; lock(false); show();
      cancel.textContent = "Close"; bar.hidden = true;
      msg.textContent = String(e) === "cancelled" ? "Cancelled." : "Failed: " + e;
    } finally { off?.(); }
  });
  const stop = () => { stopping = true; msg.textContent = "Stopping…"; invoke("cancel_export").catch(() => {}); };
  cancel.addEventListener("click", () => { if (running) stop(); else close(); });

  const box = el("div", { class: "upd-box crop-box", role: "dialog", "aria-modal": "true", "aria-label": "Quick crop" },
    el("div", { class: "upd-top" }, el("h3", { text: "Quick crop" }), el("span", { class: "sub crop-name", text: shownName(c), title: c.name })),
    el("div", { class: "upd-body" },
      el("div", { class: "crop-stage" }, video), strip,
      el("div", { class: "crop-row" }, playB, len, el("span", { class: "crop-chips" }, ...lasts, allB)),
      el("div", { class: "crop-row" }, el("label", { class: "crop-t" }, "Start", boxes.start), here[0], el("label", { class: "crop-t" }, "End", boxes.end), here[1]),
      msg, bar),
    el("div", { class: "upd-actions" }, cancel, go));
  const back = el("div", { class: "upd-back", id: "crop-back" }, box);
  back.addEventListener("click", (e) => { if (e.target === back && !running) close(); });
  back.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !running) { e.stopPropagation(); close(); }
    else if (e.key === " " && !e.target.closest("button, input")) { e.preventDefault(); toggle(); }
  });
  document.body.append(back);
  syncPlay(); lock(true); show(); cancel.focus();

  invoke("clip_info", { path: c.path }).then((i) => {
    if (closed) return;
    if (!(i.duration > Clips.CUT_MIN)) { msg.textContent = "This clip is too short to crop."; return; }
    duration = i.duration;
    lock(false);
    for (const b of lasts) b.hidden = +b.dataset.last >= duration;
    setCut({ start: 0, end: duration });
    hs.start.focus();
    invoke("clip_strip", { path: c.path, duration, frames: CROP_STRIP }).then((p) => { if (!closed) { pics.src = fileSrc(p); pics.hidden = false; } }).catch(() => {});   // the pictures are only decoration
  }).catch((e) => { if (!closed) msg.textContent = "Couldn't read this clip: " + e; });
}

let playing = null;
function play(c) {
  playing = c;
  $("#player-title").textContent = c.name;
  const v = $("#player-video");
  v.src = fileSrc(c.path);
  $("#player").hidden = false;
  v.play().catch(() => {});
}
function closePlayer() {
  const v = $("#player-video");
  v.pause();
  v.removeAttribute("src");
  v.load();
  $("#player").hidden = true;
}
$("#player-close").addEventListener("click", closePlayer);
$("#player-edit").addEventListener("click", () => { if (playing) openEditor(playing); });
$("#player").addEventListener("click", (e) => { if (e.target.id === "player") closePlayer(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#player").hidden) closePlayer(); });

$("#open-folder").addEventListener("click", () => invoke("open_clips_folder").catch((e) => toast(String(e))));

// ---------- saving settings ----------
let saveTimer;
let pendingPatch = {};
function save(patch, message = "Saved. Applies within 2 seconds") {
  Object.assign(settings, patch);
  Object.assign(pendingPatch, patch);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    const sent = pendingPatch;
    pendingPatch = {};
    try {
      const resp = await invoke("save_settings", { settings });
      // Keep edits made while this save was in flight (they save next).
      const newer = {};
      for (const k in pendingPatch) newer[k] = pendingPatch[k];
      settings = { ...resp, ...newer };
      applySettingsLook();
      if (message) toast(message);
      renderAll();
      refreshStatus();
    } catch (e) { toast("Not saved: " + e); }
  }, 150);
}

// ---------- setting cards ----------
const FPS_WORD = ["None", "Low", "Medium", "High"];
const Q_WORD = ["Low", "OK", "Good", "Best"];
const Z_WORD = ["Small", "Medium", "Large", "Huge"];

function meter(label, level, words, fps) {
  const none = level == null;
  return el("div", {},
    el("div", { class: "meter-top" }, el("span", { text: label }), el("span", { text: none ? "No effect" : words[level] })),
    el("div", { class: "segs" + (fps ? " fps" : "") }, [0, 1, 2, 3].map((i) => el("i", { class: !none && i <= level ? `on l${level}` : "" }))));
}

// def: { key, name, what, rec, options: [{ value, label, best, f, q, z }] }
function settingCard(def) {
  const current = settings[def.key];
  const sel = def.options.find((o) => o.value === current) || def.options.find((o) => o.value === def.rec) || def.options[0];
  const recOpt = def.options.find((o) => o.value === def.rec);
  const hasMeters = def.options.some((o) => o.f != null || o.q != null || o.z != null);
  // On/off settings also get a switch; CSS shows it instead of the On/Off chips (Appearance can switch back).
  const isOnOff = def.options.length === 2 && def.options[0].value === true && def.options[1].value === false;
  const on = current === true;
  const sw = isOnOff ? el("button", { class: "tgl", role: "switch", "aria-checked": String(on), "aria-label": def.name,
    onclick: () => save({ [def.key]: !on }) }, el("span", { class: "tk" }), el("span", { class: "tt", text: on ? "On" : "Off" })) : null;
  return el("div", { class: "card setting" + (isOnOff ? " onoff" : "") },
    el("div", { class: "about" },
      el("h3", { text: def.name }),
      el("p", { text: def.what }),
      recOpt ? el("div", { class: "rec" }, "Recommended: ", el("span", { text: recOpt.label })) : null),
    el("div", { class: "pick" },
      sw,
      el("div", { class: "chips", role: "group", "aria-label": def.name },
        def.options.map((o) => el("button", {
          class: "chip", "aria-pressed": String(o === sel),
          onclick: () => save({ [def.key]: o.value }),
        }, o.label, o.value === def.rec ? el("span", { class: "rec-star", text: "★", "aria-label": "recommended" }) : null))),
      el("div", { class: "explain" },
        el("div", { class: "best" }, el("b", { text: "Best for: " }), sel.best),
        hasMeters ? el("div", { class: "meters" }, meter("FPS cost", sel.f, FPS_WORD, true), meter("Quality", sel.q, Q_WORD), meter("File size", sel.z, Z_WORD)) : null)));
}

/// About how much RAM `seconds` of replay buffer takes at the current quality,
/// frame rate and audio tracks (MB). Video at its average bitrate, as the tray sets it.
function bufferMB(seconds) {
  const p = presets.find((x) => x.name === settings.quality);
  const videoMbps = p
    ? p.mbps * Math.pow(Math.max(60, settings.fps) / 60, 0.6)
    : 6; // unknown preset
  const tracks = settings.audio_capture === "game_only" ? 1 : settings.audio_mode === "separate"
    ? 1 + [settings.volume_game, settings.volume_discord, settings.volume_mic].filter((v) => v > 0).length
    : (settings.record_stems ? 4 : 1);
  return Math.round(((videoMbps + (tracks * settings.audio_kbps) / 1000) * seconds) / 8);
}
const ramNote = (s) => `Uses about ${bufferMB(s)} MB of RAM while you play (not FPS).`;
const lengthLabel = (s) => (s < 60 ? `${s} s` : s % 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s / 60} min`);

function qualityDef() {
  const info = {
    "360p": ["Smallest files. Fine on phones and for quick memes; text and far-away details get soft.", 0, 0, 0],
    "480p": ["Small files that are quick to send. Good on phones.", 0, 1, 0],
    "720p": ["The best balance: sharp on any phone and in Discord, small files, light on weak PCs.", 1, 2, 1],
    "1080p": ["Full HD for YouTube or big screens. Bigger files, a bit more work for the GPU.", 1, 3, 2],
    "1440p": ["Very sharp on 1440p+ monitors. Large files; best with a strong graphics card.", 2, 3, 3],
  };
  return {
    key: "quality", name: "Quality", rec: "720p",
    what: "Resolution and file size of your clips. Lower means smaller files that are quicker to send, and less work for your PC.",
    options: [
      ...presets.map((p) => {
        const [best, f, q, z] = info[p.name] || ["", 1, 2, 1];
        const mb = Math.round((p.mbps * Math.pow(Math.max(60, settings.fps) / 60, 0.6) * settings.clip_seconds) / 8); // same scaling as the tray
        return { value: p.name, label: p.name, best: `${best} About ${mb} MB per ${settings.clip_seconds} s clip.`, f, q, z };
      }),
    ],
  };
}

const RECORDING_TIMING = {
  key: "frame_timing", name: "Frame timing", rec: "smooth",
  what: "How each frame's time is written. Only matters if you edit clips in After Effects or Premiere.",
  options: [
    { value: "smooth", label: "Smoothest", best: "Watching and sharing. Every frame keeps the exact moment it was on your screen, so clips play as smoothly as you played." },
    { value: "constant", label: "For video editors", best: "After Effects, Premiere and Resolve: every frame exactly evenly spaced, so editors read the clip perfectly. If your screen's refresh rate isn't a multiple of the clip's (60 fps on a 144 Hz screen), motion looks slightly uneven." },
  ],
};

const RECORDING_GPU_PRIORITY = {
  key: "gpu_priority", name: "Recorder GPU priority", rec: 0,
  what: "How much graphics-chip time Archy's encoder gets compared with your game. Matters most on integrated graphics, where both share one chip. If your clips look choppy or laggy while the game itself runs fine, raise it.",
  options: [
    { value: -4, label: "Yield to game", best: "Zero risk to game FPS, but on integrated graphics the encoder can fall behind and clips lose frames." },
    { value: 0, label: "Equal to game", best: "Most people. Same priority as the game: smooth clips, and game FPS stayed the same in testing. The default." },
    { value: 1, label: "Above game", best: "Clips still choppy at Equal. Can take a little FPS from the game; may need Archy run as administrator to take effect." },
    { value: 2, label: "Highest", best: "Last resort for choppy clips. Most likely to cost game FPS; may need administrator." },
  ],
};

const RECORDING_SESSION = () => ({
  key: "session_mode", name: "Record whole sessions", rec: "hotkey",
  what: `Also writes everything you play to one long video in your clips folder, besides the replay buffer. No extra encoding (it's the same video), so no FPS cost; it uses disk space: about ${(bufferMB(3600) / 1000).toFixed(1)} GB per hour at your quality. While it records, your clip key also adds a bookmark you can jump to in the editor.`,
  options: [
    { value: "off", label: "Off", best: "Most people: save the moments with your clip key." },
    { value: "hotkey", label: "With a hotkey", best: "Recording a match or a stream on purpose: press your session key above to start, then to pause and resume. The default." },
    { value: "always", label: "Always", best: "Never missing anything: every game is recorded start to finish. Watch your disk space (the clips folder limit applies)." },
  ],
});

const RECORDING_LIMIT = {
  key: "clips_max_gb", name: "Clips folder size limit", rec: 0,
  what: "When the clips folder grows past this, Archy moves the oldest clips to the Recycle Bin after each save (you can still restore them there). The clip you just saved is always kept.",
  options: [
    { value: 0, label: "No limit", best: "Keeping every clip. Archy warns when the drive gets nearly full." },
    { value: 10, label: "10 GB", best: "Small drives and laptops." },
    { value: 25, label: "25 GB", best: "Most people: hundreds of clips, and old ones clear themselves." },
    { value: 50, label: "50 GB", best: "Recording at 1440p or 144 fps, which makes bigger clips." },
    { value: 100, label: "100 GB", best: "Big drives, if you rarely clean up." },
  ],
};

const RECORDING = () => [
  qualityDef(),
  { key: "fps", name: "Frame rate", rec: 60,
    what: "Frames per second in your clips (24–144). Archy only takes this many even if your game runs at 240, so lower saves real work. A clip can't be smoother than your monitor: 120 and 144 need a monitor that runs that fast.",
    options: [
      { value: 24, label: "24", best: "A film-like look with the lowest load. Fast games look choppy.", f: 0, q: 1, z: 0 },
      { value: 30, label: "30", best: "Weak laptops or slow-paced games. Half the work of 60.", f: 0, q: 1, z: 0 },
      { value: 45, label: "45", best: "A middle ground for integrated graphics that struggle with 60.", f: 1, q: 2, z: 1 },
      { value: 60, label: "60", best: "Most people. Smooth motion; what YouTube and Discord play best.", f: 1, q: 2, z: 2 },
      { value: 75, label: "75", best: "High-refresh players who want slightly smoother clips.", f: 2, q: 3, z: 2 },
      { value: 90, label: "90", best: "Very smooth clips for fast shooters, on a high-refresh monitor.", f: 2, q: 3, z: 3 },
      { value: 120, label: "120", best: "120 Hz monitors and slow-motion edits. Clips are about 1.5x the size of 60 fps, so every frame stays as sharp.", f: 3, q: 3, z: 3 },
      { value: 144, label: "144", best: "144 Hz monitors: clips look exactly as smooth as you played, at about 1.7x the size of 60 fps. The most work for your graphics chip: run “Check what this PC can record” first.", f: 3, q: 3, z: 3 },
    ] },
  { key: "codec", name: "Video format", rec: "h264",
    what: "How clips are compressed. All formats cost the same FPS (the GPU's video chip does the work); newer ones look better at the same size but play in fewer places.",
    options: [
      { value: "h264", label: "H.264", best: "Sending clips. Plays everywhere: Discord previews, phones, every editor and site.", f: 1, q: 1, z: 2 },
      { value: "hevc", label: "HEVC", best: "Better-looking clips at the same size. Some apps and older PCs won't preview it.", f: 1, q: 2, z: 1 },
      { value: "av1", label: "AV1", best: "Best quality per MB on new GPUs (RTX 40+, Radeon RX 7000+, Intel Arc). Many apps can't preview it yet.", f: 1, q: 3, z: 0 },
      { value: "auto", label: "Auto", best: "Archy uses the best format your graphics chip encodes in hardware.", f: 1, q: 3, z: 1 },
    ] },
  { key: "efficiency_mode", name: "Efficiency mode", rec: true,
    what: "Keeps Archy away from your game's CPU time: low priority, power-saving scheduling, and on newer Intel/AMD chips only the efficiency cores.",
    options: [
      { value: true, label: "On", best: "Everyone. In Roblox this cut Archy's FPS cost to about 2–3%.", f: 0 },
      { value: false, label: "Off", best: "Only if clips drop frames on a PC with very few cores.", f: 2 },
    ] },
  { key: "clip_seconds", name: "Clip length", rec: 30,
    what: "How far back a clip goes when you press your save hotkey. Longer clips use more RAM while you play, not more FPS.",
    options: [15, 30, 45, 60, 90, 120, 180, 300].map((s) => ({ value: s, label: lengthLabel(s),
      best: `${{ 15: "Quick reactions and single kills.", 30: "Most moments.", 45: "Plays with a longer build-up.", 60: "Whole fights or rounds.", 90: "Long fights.", 120: "Full rounds and comebacks.", 180: "Whole matches in short games.", 300: "Everything in the last 5 minutes." }[s]} ${ramNote(s)}` })) },
  { key: "long_clip_seconds", name: "Long clip length", rec: 60,
    what: "What your long-clip hotkey saves. Archy keeps this much in memory.",
    options: [30, 60, 90, 120, 180, 300].map((s) => ({ value: s, label: lengthLabel(s),
      best: `${s <= 60 ? "Catch what just happened." : "Catch a whole round or match."} ${ramNote(s)}` })) },
];

/// Setting: the size the "Custom size" compressor starts at (10 MB - 10 GB, log slider + exact entry).
function compressCard() {
  let mb = Math.min(MAX_MB, Math.max(MIN_MB, settings.compress_mb || 100));
  const pos = (v) => Math.round(1000 * Math.log(v / MIN_MB) / Math.log(MAX_MB / MIN_MB));
  const range = el("input", { type: "range", min: 0, max: 1000, step: 1, value: pos(mb), "aria-label": "Compressed amount" });
  const num = el("input", { type: "number", class: "cmp-num", min: 0, step: "any", "aria-label": "Exact size" });
  const unit = el("select", { class: "cmp-unit", "aria-label": "Unit" }, el("option", { value: "MB", text: "MB" }), el("option", { value: "GB", text: "GB" }));
  const msg = el("p", { class: "sub cmp-msg" });
  const show = () => { const gb = unit.value === "GB"; num.value = String(+(gb ? mb / 1000 : mb).toFixed(gb ? 2 : 0)); range.value = pos(mb); range.style.setProperty("--fill", range.value / 10 + "%"); };
  if (mb >= 1000) unit.value = "GB";
  const commit = (v, typed) => {
    msg.textContent = "";
    if (!Number.isFinite(v)) v = mb;
    if (v < MIN_MB) { v = MIN_MB; if (typed) msg.textContent = "The smallest amount is 10 MB."; }
    if (v > MAX_MB) { v = MAX_MB; if (typed) msg.textContent = "The biggest amount is 10 GB."; }
    mb = Math.round(v); show(); save({ compress_mb: mb }, `Compressed amount: ${sizeLbl(mb)}`);
  };
  range.addEventListener("input", () => { mb = Math.round(MIN_MB * Math.pow(MAX_MB / MIN_MB, range.value / 1000)); show(); });
  range.addEventListener("change", () => commit(mb));
  num.addEventListener("change", () => commit(parseFloat(num.value) * (unit.value === "GB" ? 1000 : 1), true));
  unit.addEventListener("change", show);
  show();
  return el("div", { class: "card setting" },
    el("div", { class: "about" }, el("h3", { text: "Compressed amount" }),
      el("p", { text: "How big the \"Custom size\" button on a clip makes its copy, to start with (10 MB to 10 GB). You can change it each time. It never goes above the clip's own size. For Discord's free limit, pick 10 MB." })),
    el("div", { class: "pick" }, range, el("div", { class: "cmp-row" }, num, unit), msg));
}

function renderRecording() {
  $("#recording-settings").replaceChildren(...RECORDING().map(settingCard), selfTestCard(), gpuPicker(), settingCard(RECORDING_GPU_PRIORITY), settingCard(RECORDING_TIMING), settingCard(RECORDING_LIMIT), compressCard());
  loadGpus();
}

// ---------- "Check what this PC can record" ----------
// Records a test window at 60, 120 and 144 fps and checks every frame for
// tearing, smudging, skipped frames and an uneven frame rate.
const selfTest = { running: false, results: [], error: "" };

function selfTestCard() {
  const rows = selfTest.results.map((r) => {
    const verdict = r.error ? `Couldn't test: ${r.error}`
      : r.pass ? "Smooth and clean"
      : r.clean ? `Clean, but ${r.skipped} frames were missed: the PC was too busy (a game or app running?)`
      : `Problems: ${[r.tears && "tearing", r.smudges && "smudging", r.backwards && "frames out of order", r.wrong_colours && "wrong colours", r.decode_errors && "broken video"].filter(Boolean).join(", ") || "not smooth"}`;
    return el("div", { class: "selftest-row" + (r.pass ? " ok" : " bad") },
      el("b", { text: `${r.fps} fps` }),
      el("span", { text: verdict }),
      el("span", { class: "sub", text: r.error ? "" : `${r.encoder} · ${Math.round(r.cpu_core_pct)}% CPU` }));
  });
  const best = selfTest.running ? null : Math.max(0, ...selfTest.results.filter((r) => r.pass).map((r) => r.fps));
  const done = !selfTest.running && selfTest.results.length > 0;
  const actions = [el("button", { class: "btn" + (done ? "" : " primary"), text: selfTest.running ? "Testing…" : done ? "Test again" : "Run the check", disabled: selfTest.running ? "" : null, onclick: runSelfTest })];
  if (done) actions.unshift(el("button", { class: "btn", text: "Copy report", title: "Copies the results with your GPU, driver and Windows version, to paste when asking for help", onclick: copySelfTestReport }));
  if (done && best && best !== settings.fps) {
    actions.push(el("button", { class: "btn primary", text: `Use ${best} fps`, onclick: () => { save({ fps: best }, `Frame rate: ${best}`); renderRecording(); } }));
  }
  return el("div", { class: "card setting", id: "self-test" },
    el("div", { class: "about" }, el("h3", { text: "Check what this PC can record" }),
      el("p", { text: "Records a test pattern at 60, 120 and 144 fps and checks every frame for tearing, smudging and skipped frames. Takes about a minute; a test window pops up while it runs. Close your game first for a fair result." })),
    el("div", { class: "pick" },
      rows.length ? el("div", { class: "selftest-rows" }, rows) : null,
      done ? el("p", { class: "sub", text: best ? `Your PC records ${best} fps cleanly.` : "Even 60 fps missed frames. Close games and heavy apps and test again; if it still misses, try 30 or 45 fps or a lower quality." } ) : null,
      el("div", { class: "welcome-actions" }, actions)));
}

/// Everything someone helping needs, as text to paste (nothing is sent anywhere).
async function copySelfTestReport() {
  let version = "";
  try { version = await invoke("app_version"); } catch { /* older build */ }
  const report = { archy: version, settings: { quality: settings.quality, fps: settings.fps, codec: settings.codec, encoder_gpu: settings.encoder_gpu }, results: selfTest.results };
  const text = "Archy self-test report\n" + JSON.stringify(report, null, 2);
  try { await navigator.clipboard.writeText(text); toast("Report copied. Paste it where you're asking for help"); }
  catch { toast("Couldn't copy the report"); }
}

async function runSelfTest() {
  if (selfTest.running) return;
  selfTest.running = true;
  selfTest.results = [];
  const redraw = () => $("#self-test")?.replaceWith(selfTestCard());
  redraw();
  for (const fps of [60, 120, 144]) {
    let r;
    try { r = await invoke("self_test", { fps }); } catch (e) { r = { fps, error: String(e) }; }
    selfTest.results.push(r);
    redraw();
    if (r.error && !r.fps) break;
  }
  selfTest.running = false;
  redraw();
}

// ---------- GPU picker ----------
let gpus = null;
async function loadGpus() {
  if (gpus === null) {
    try { gpus = await invoke("gpus"); } catch { gpus = []; }
  }
  const box = $("#gpu-picker");
  if (box) box.replaceWith(gpuPicker());
}

function gpuPicker() {
  const list = gpus || [];
  const select = el("select", { class: "input", "aria-label": "GPU that records" },
    el("option", { value: "", text: "Automatic (recommended)" }),
    list.map((g) => el("option", {
      value: g.id,
      text: g.encoders.length ? `${g.name} (${g.encoders.join(", ")})` : `${g.name} (no video encoder)`,
      disabled: g.encoders.length ? null : "",
    })));
  select.value = list.some((g) => g.id === settings.encoder_gpu) ? settings.encoder_gpu : "";
  select.addEventListener("change", () => save({ encoder_gpu: select.value }, `Recording GPU: ${select.selectedOptions[0].text}`));
  const chosen = list.find((g) => g.id === select.value);
  const best = !chosen
    ? "Archy picks a GPU that can record, and switches to another if one can't. Right for almost everyone."
    : chosen.integrated
      ? "Built-in graphics: your graphics card stays fully free for the game (best FPS, better battery on laptops). Clips look very slightly softer."
      : "Graphics card: often slightly sharper clips, but recording uses a little of the GPU your game runs on.";
  return el("div", { class: "card setting", id: "gpu-picker" },
    el("div", { class: "about" }, el("h3", { text: "GPU that records" }),
      el("p", { text: "Which graphics chip encodes your clips. Only matters on PCs with two (e.g. Intel + NVIDIA laptops)." })),
    el("div", { class: "pick" },
      el("div", { class: "field" }, select),
      el("div", { class: "explain" }, el("div", { class: "best" }, el("b", { text: "Best for: " }), best)),
      el("p", { class: "sub", text: gpus === null ? "Looking for GPUs…" : "If the chosen GPU can't record (driver problem, unplugged), Archy falls back to Automatic so you never miss a clip." })));
}

// ---------- screens (listed in the Game menu) ----------
let monitors = [];
async function loadMonitors() {
  try { monitors = await invoke("monitors"); } catch { monitors = []; }
}

/// A list of program file names with "pick from open apps" and "type a name".
function appListCard(key, title, about, placeholder) {
  const list = settings[key];
  const has = (exe) => list.some((g) => g.toLowerCase() === exe.toLowerCase());
  const addName = (name) => { if (name && !has(name)) save({ [key]: [...list, name] }, `Added ${name}`); };
  const input = el("input", { class: "input", placeholder, "aria-label": `Add to ${title}` });
  const add = () => { addName(input.value.trim()); input.value = ""; };
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") add(); });
  // Searchable list of open apps: type part of a name or file name to narrow it down.
  let apps = [];
  const search = el("input", { class: "input", type: "search", placeholder: "Search open apps…", "aria-label": `Search running apps for ${title}` });
  const results = el("div", { class: "app-results", role: "listbox", "aria-label": "Open apps" });
  const showRunning = () => {
    const q = search.value.trim().toLowerCase();
    const hits = apps.filter((a) => !q || a.title.toLowerCase().includes(q) || a.exe.toLowerCase().includes(q));
    results.replaceChildren(...(hits.length ? hits.map((a) => el("button", { class: "app-opt", role: "option", onclick: () => addName(a.exe) },
      el("b", { text: a.title }), el("span", { text: a.exe + (has(a.exe) ? " · added" : "") })))
      : [el("p", { class: "sub", style: "margin:6px 10px", text: apps.length ? "No match. Type the file name below instead." : "No apps found." })]));
  };
  const loadRunning = async () => { apps = await invoke("running_apps").catch(() => []); showRunning(); };
  search.addEventListener("input", showRunning);
  loadRunning();
  return el("div", { class: "card" },
    el("h3", { text: title }),
    el("p", { class: "sub", text: about }),
    el("div", { class: "chips", style: "margin:14px 0" }, list.length ? list.map((g) =>
      el("span", { class: "tag" }, g, el("button", { "aria-label": `Remove ${g}`, text: "×", onclick: () => save({ [key]: list.filter((x) => x !== g) }, `Removed ${g}`) })))
      : el("span", { class: "sub", text: "Nothing here yet." })),
    el("div", { class: "field" }, search, el("button", { class: "btn", text: "Refresh", onclick: loadRunning })),
    results,
    el("p", { class: "sub", style: "margin:12px 0 6px", text: "Or type the program's file name:" }),
    el("div", { class: "field" }, input, el("button", { class: "btn", text: "Add", onclick: add })));
}

function renderGames() {
  $("#games-settings").replaceChildren(
    settingCard({ key: "auto_record", name: "What Archy records by itself", rec: "games",
      what: "Your \"Always record these\" list always records. This is about everything else that fills the screen.",
      options: [
        { value: "games", label: "Games only", best: "Almost everyone. Archy records fullscreen games it recognises (Steam, Epic, Riot, Xbox, Roblox, Minecraft, Unity and Unreal games, and Windows' own games list) and leaves other apps alone. If it misses a game, add it below." },
        { value: "fullscreen", label: "Any fullscreen app", best: "Rare or home-made games Archy doesn't recognise. It can also record other fullscreen programs, so put those in \"Never record these\". A real game still takes over when you open one." },
      ] }),
    appListCard("games", "Always record these", "The program file of each game. Archy starts recording when one is in front.",
      "Game file name, e.g. VALORANT-Win64-Shipping.exe"),
    appListCard("never_record", "Never record these",
      "Apps Archy should leave alone, even when they're fullscreen or in front: a video player, a launcher, a work app. This list wins over everything else.",
      "Program file name, e.g. Netflix.exe"));
}

function renderStorage() {
  const folder = el("input", { class: "input", value: settings.save_folder, "aria-label": "Clips folder" });
  $("#storage-settings").replaceChildren(
    el("div", { class: "card" },
      el("h3", { text: "Save clips to" }),
      el("div", { class: "field", style: "margin-top:10px" }, folder,
        el("button", { class: "btn primary", text: "Browse…", onclick: async () => {
          const picked = await invoke("pick_folder").catch(() => null);
          if (picked) save({ save_folder: picked }, "Clips folder changed");
        } }),
        el("button", { class: "btn", text: "Save typed path", onclick: () => save({ save_folder: folder.value.trim() }, "Clips folder changed") }),
        el("button", { class: "btn", text: "Open", onclick: () => invoke("open_clips_folder").catch((e) => toast(String(e))) })),
      el("p", { class: "sub", style: "margin-top:10px", text: "Any folder on this PC works. Optional: pick your OneDrive or Google Drive folder and their app backs clips up for you. Archy itself never touches the internet." })),
    settingCard({ key: "copy_after_save", name: "Copy every new clip", rec: true,
      what: "Right after a clip saves, it's on your clipboard. Alt-tab to Discord and press Ctrl+V.",
      options: [
        { value: true, label: "On", best: "Sending clips to friends right away. Nothing to click." },
        { value: false, label: "Off", best: "Keeping your clipboard as it was. You can still copy any clip from the library." },
      ] }));
}

// Physical keys (e.code), so Shift+1 is "Shift+1" not "!", and layouts don't matter.
const CODE_NAMES = {
  BracketLeft: "[", BracketRight: "]", Semicolon: ";", Quote: "'", Comma: ",", Period: ".",
  Slash: "/", Backslash: "\\", Minus: "-", Equal: "=", Backquote: "`",
  NumpadAdd: "NumPlus", NumpadSubtract: "NumMinus", NumpadMultiply: "NumMultiply",
  NumpadDivide: "NumDivide", NumpadDecimal: "NumDecimal",
  ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right",
  Space: "Space", Tab: "Tab", Enter: "Enter", Backspace: "Backspace",
  Insert: "Insert", Delete: "Delete", Home: "Home", End: "End", PageUp: "PageUp", PageDown: "PageDown",
  Pause: "Pause", ScrollLock: "ScrollLock",
};
function keyName(e) {
  const c = e.code;
  if (/^(Control|Shift|Alt|Meta|OS)(Left|Right)?$/.test(c)) return null;
  if (/^F\d{1,2}$/.test(c)) return c;
  let m = c.match(/^Key([A-Z])$/) || c.match(/^Digit(\d)$/);
  if (m) return m[1];
  m = c.match(/^Numpad(\d)$/);
  if (m) return "Num" + m[1];
  return CODE_NAMES[c] || null;
}
// Keys you type with: bound alone, Windows would swallow them everywhere (chat, Discord).
const TYPING_KEY = /^([A-Z0-9]|[\[\];',./\\=`-]|Space|Tab|Enter|Backspace)$/;

/// Turns `box` into a "press keys" button; `onValue(text)` gets the new key.
function captureKey(box, shown, onValue) {
  box.addEventListener("click", () => {
    box.classList.add("listening");
    box.textContent = "Press keys…";
    const onKey = (e) => {
      e.preventDefault();
      if (e.key === "Escape") return done(null);
      const name = keyName(e);
      if (!name) return;
      const mods = [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Win"].filter(Boolean);
      if (!mods.length && TYPING_KEY.test(name)) {
        toast(`Add Ctrl, Alt or Shift: "${name}" alone would stop working for typing everywhere.`);
        return;
      }
      done([...mods, name].join("+"));
    };
    const done = (value) => {
      window.removeEventListener("keydown", onKey, true);
      box.classList.remove("listening");
      if (value) onValue(value);
      else box.textContent = shown();
    };
    window.addEventListener("keydown", onKey, true);
  });
}

function hotkeyRow(key, label, desc) {
  const shown = () => settings[key] || "Off";
  const box = el("button", { class: "input keybox", text: shown(), "aria-label": `Change hotkey for ${label}` });
  captureKey(box, shown, (value) => save({ [key]: value }, `Hotkey set to ${value}`));
  const clear = settings[key]
    ? el("button", { class: "btn", text: "Turn off", onclick: () => save({ [key]: "" }, `${label} hotkey turned off`) })
    : null;
  return el("div", { class: "row" }, el("div", { class: "label" }, el("b", { text: label }), el("span", { text: desc })), el("div", { class: "field" }, box, clear));
}

function renderHotkeys() {
  $("#hotkey-settings").replaceChildren(el("div", { class: "card" },
    hotkeyRow("hotkey_save", "Save clip", `Saves the last ${lengthLabel(settings.clip_seconds)}`),
    hotkeyRow("hotkey_save_long", "Save long clip", `Saves the last ${lengthLabel(settings.long_clip_seconds)}`),
    hotkeyRow("hotkey_pause", "Pause / resume", "Stops recording completely: zero load. End by default, separate from the save key; clear it to turn it off. The tray menu can pause too."),
    hotkeyRow("hotkey_screenshot", "Screenshot", "Saves a full-size picture (PNG) of the game into your clips. Off until you set a key; costs nothing until you press it."),
    hotkeyRow("hotkey_session", "Whole-session recording: start / stop", "Press once to start recording the whole session to one video, again to end it. Your replay buffer and clip keys keep working the whole time."),
    hotkeyRow("hotkey_session_pause", "Whole-session recording: pause / resume", "Pauses and resumes the session video without ending it. Does nothing if no session is recording.")),
    settingCard(RECORDING_SESSION()),
    extraHotkeysCard());
}

const EXTRA_MAX = 8;
/// More clip hotkeys, each with its own length. Empty by default: no change.
function extraHotkeysCard() {
  const list = settings.extra_hotkeys || [];
  const put = (next, msg) => save({ extra_hotkeys: next }, msg);
  const rows = list.map((h, i) => {
    const shown = () => h.key || "Press to set";
    const box = el("button", { class: "input keybox", text: shown(), "aria-label": `Key for extra clip hotkey ${i + 1}` });
    captureKey(box, shown, (value) => put(list.map((x, j) => (j === i ? { ...x, key: value } : x)), `Hotkey set to ${value}`));
    const length = el("select", { class: "input", "aria-label": `Clip length for extra hotkey ${i + 1}` },
      [15, 30, 60, 90, 120, 180, 300].map((s) => el("option", { value: s, text: lengthLabel(s), selected: s === h.seconds ? "" : null })));
    length.addEventListener("change", () => put(list.map((x, j) => (j === i ? { ...x, seconds: Number(length.value) } : x)), `Saves the last ${lengthLabel(Number(length.value))}`));
    const remove = el("button", { class: "btn", text: "Remove", onclick: () => put(list.filter((_, j) => j !== i), "Hotkey removed") });
    return el("div", { class: "row" },
      el("div", { class: "label" }, el("b", { text: `Clip key ${i + 1}` }), el("span", { text: h.key ? `Saves the last ${lengthLabel(h.seconds)}` : "Not set yet" })),
      el("div", { class: "field" }, box, length, remove));
  });
  const longest = Math.max(settings.clip_seconds, settings.long_clip_seconds,
    ...settings.voice_phrases.map((p) => p.seconds), ...list.filter((h) => h.key).map((h) => h.seconds));
  const add = el("button", { class: "btn", text: "+ Add a clip hotkey", disabled: list.length >= EXTRA_MAX ? "" : null,
    onclick: () => put([...list, { key: "", seconds: 120 }], "Added: now press its key") });
  return el("div", { class: "card" },
    el("h3", { text: "More clip hotkeys" }),
    el("p", { class: "sub", text: `Each key saves its own length, e.g. Ctrl+F8 for the last 2 minutes. Archy keeps the longest of all your clip lengths in memory: now ${lengthLabel(longest)}, about ${bufferMB(longest)} MB of RAM. It never costs FPS.` }),
    ...rows,
    el("div", { class: "field", style: "margin-top:10px" }, add));
}

const onOff = (key, name, what, onBest, offBest, rec = true) => settingCard({ key, name, what, rec,
  options: [{ value: true, label: "On", best: onBest }, { value: false, label: "Off", best: offBest }] });

let devices = { mics: [], outputs: [] };
async function loadDevices() {
  try {
    const [mics, outputs] = await Promise.all([invoke("audio_devices", { input: true }), invoke("audio_devices", { input: false })]);
    devices = { mics, outputs };
  } catch { /* keep the last list */ }
  renderAudio();
}

function devicePicker(key, list, label, what, note) {
  const select = el("select", { class: "input", "aria-label": label },
    el("option", { value: "", text: "Windows default" }),
    list.map((d) => el("option", { value: d.id, text: d.name })));
  select.value = list.some((d) => d.id === settings[key]) ? settings[key] : "";
  select.addEventListener("change", () => save({ [key]: select.value }, `${label}: ${select.value ? select.selectedOptions[0].text : "Windows default"}`));
  return el("div", { class: "card setting" },
    el("div", { class: "about" }, el("h3", { text: label }), el("p", { text: what })),
    el("div", { class: "pick" },
      el("div", { class: "field" }, select, el("button", { class: "btn", text: "Refresh", onclick: loadDevices })),
      note ? el("p", { class: "sub", text: note }) : null));
}

// Apps playing sound now: refreshed every 30 s, only while this page is open.
let appsTimer = null;
let playingApps = [];
let appsLoaded = false;
async function loadApps() {
  if (!settings.audio_per_app || $("#audio-settings")?.offsetParent === null) return;
  try { playingApps = await invoke("playing_apps"); } catch { playingApps = []; }
  appsLoaded = true;
  renderAudio();
}
// App icons by lower-case name; apps with none get a generic window glyph.
const iconCache = {};
function appIcon(name) {
  const u = iconCache[name.toLowerCase()];
  if (u) return el("img", { class: "app-ico", src: u, alt: "" });
  const s = el("span", { class: "app-ico fallback", "aria-hidden": "true" });
  s.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M3 9h18"/></svg>';
  return s;
}
function perAppCard() {
  clearInterval(appsTimer);
  appsTimer = settings.audio_per_app ? setInterval(loadApps, 30000) : null;
  if (settings.audio_per_app && !appsLoaded) setTimeout(loadApps, 0);
  const sw = onOff("audio_per_app", "Per-app volume", "Detects apps playing sound (Spotify, your browser...) and records each as its own track, so the editor shows a volume slider for exactly the apps in that clip.",
    "Mixing each app later in the editor.", "Fewer audio tracks to encode (slightly lighter).");
  if (!settings.audio_per_app) return sw;
  return el("div", {}, sw, el("div", { class: "card setting" },
    el("div", { class: "about" }, el("h3", { text: "Apps to record" }), el("p", { text: "Ticked apps get their own track and editor slider. Untick an app (Discord chat, WhatsApp, a browser...) and Archy never records it. A newly playing ticked app is added within about 30 seconds, mid-session." })),
    el("div", { class: "pick" }, (() => {
      const blocked = settings.audio_app_blocked || [];
      const pnames = playingApps.map((a) => a.name);
      const names = [...new Set([...pnames, ...blocked].map((a) => a.toLowerCase()))]
        .map((l) => [...pnames, ...blocked].find((a) => a.toLowerCase() === l));
      if (!names.length) return el("p", { class: "sub", text: "Nothing is playing sound right now." });
      return el("div", { class: "chips" }, names.map((a) => {
        const off = blocked.some((b) => b.toLowerCase() === a.toLowerCase());
        const hit = playingApps.find((p) => p.name.toLowerCase() === a.toLowerCase());
        const live = !!hit;
        if (hit?.icon) iconCache[a.toLowerCase()] = hit.icon;
        const chip = el("button", { class: "chip", "aria-pressed": String(!off), title: off ? "Not recorded. Click to record it again." : "Recorded. Click to stop recording it.",
          text: "",
          onclick: () => save({ audio_app_blocked: off ? blocked.filter((b) => b.toLowerCase() !== a.toLowerCase()) : [...blocked, a] }) });
        chip.append(appIcon(a), (off ? "☐ " : "☑ ") + a + (live ? "" : " (not playing)"));
        if (!iconCache[a.toLowerCase()]) invoke("app_icon", { name: a }).then((u) => { if (u) { iconCache[a.toLowerCase()] = u; renderAudio(); } }).catch(() => {});
        return chip;
      }));
    })())));
}

function renderAudio() {
  $("#audio-settings").replaceChildren(
    devicePicker("mic_device", devices.mics, "Microphone", "Which mic Archy records for your voice track.",
      "If it's unplugged, Archy uses Windows' default mic instead. Voice clipping listens on this mic too."),
    devicePicker("output_device", devices.outputs, "Speakers / headphones", "Which output track 1 (everything you heard) records from. Pick the one you actually listen on.",
      "If it's unplugged, Archy uses Windows' default output instead."),
    soundMixCard(),
    ...(settings.audio_capture === "game_only" ? [] : [perAppCard()]),
    pushToTalkCard(),
    micTestCard(),
    micCleanCard(),
    ...(settings.audio_mode === "separate" ? [] : [onOff("record_stems", "Keep each source as its own track", "In One volume mode, also record the game, Discord and your mic as separate tracks, so the editor can rebalance them after the clip is saved.",
      "Fixing the mix later in the editor.", "The lightest recording: one audio track (one audio encoder instead of four).")]),
    settingCard({ key: "audio_kbps", name: "Audio quality", rec: 160,
      what: "Bitrate per track. Audio is tiny next to video; higher is clearer music and voices.",
      options: [
        { value: 96, label: "96 kbps", best: "Smallest files. Fine for voice; music sounds a bit dull.", z: 0 },
        { value: 128, label: "128 kbps", best: "Good for most clips.", z: 1 },
        { value: 160, label: "160 kbps", best: "Clear game sound and music. The default.", z: 1 },
        { value: 192, label: "192 kbps", best: "Best quality; files about 1 MB bigger per minute per track.", z: 2 },
      ] }),
    el("h2", { text: "Voice clipping" }),
    el("div", { id: "voice-settings" }));
  // The voice section lives inside this page, so redraw it whenever the page is.
  renderVoice();
}

// What's in a clip's sound, like the editor: one main volume, or each source on
// its own. Only sliders; the mode decides which ones count (the others are off).
// ---------- push-to-talk ----------
function pushToTalkCard() {
  const on = settings.push_to_talk;
  const key = settings.push_to_talk_key;
  const box = el("button", { class: "input keybox", text: key || "Press to set", "aria-label": "Push-to-talk key" });
  // Any single key works here: push-to-talk only watches the key, it never takes
  // it away from the game or chat.
  box.addEventListener("click", () => {
    box.classList.add("listening");
    box.textContent = "Press a key…";
    const onKey = (e) => {
      e.preventDefault();
      window.removeEventListener("keydown", onKey, true);
      box.classList.remove("listening");
      if (e.key === "Escape") { box.textContent = key || "Press to set"; return; }
      const name = keyName(e);
      if (name) save({ push_to_talk_key: name }, `Push-to-talk key: ${name}`);
    };
    window.addEventListener("keydown", onKey, true);
  });
  return el("div", { class: "card setting" },
    el("div", { class: "about" }, el("h3", { text: "Push to talk" }),
      el("p", { text: "Your mic is only heard in clips while you hold a key (or a mouse side button). Useful when your keyboard, fan or room is loud. Voice clipping still hears you." })),
    el("div", { class: "pick" },
      el("div", { class: "seg", role: "group", "aria-label": "Push to talk" },
        [[false, "Off"], [true, "On"]].map(([v, label]) => el("button", {
          "aria-pressed": String(on === v), onclick: () => save({ push_to_talk: v }, v ? "Push-to-talk on" : "Push-to-talk off"),
        }, label))),
      on ? el("div", { class: "field", style: "margin-top:8px" }, box,
        el("button", { class: "btn", text: "Mouse 4", onclick: () => save({ push_to_talk_key: "Mouse4" }, "Push-to-talk: Mouse 4") }),
        el("button", { class: "btn", text: "Mouse 5", onclick: () => save({ push_to_talk_key: "Mouse5" }, "Push-to-talk: Mouse 5") })) : null,
      el("p", { class: "sub", text: on && !key ? "Pick a key: until then your mic is heard as normal." : "Costs nothing: Archy just checks the key 60 times a second." })));
}

// ---------- mic test ----------
function micTestCard() {
  const status = el("p", { class: "sub", text: "Records 5 seconds from the microphone picked above, then plays it back, so you hear what your clips will sound like." });
  const player = el("audio", { controls: true, hidden: true, style: "width:100%;margin-top:8px" });
  const btn = el("button", { class: "btn primary", text: "Test your mic" });
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    btn.textContent = "Recording… talk now";
    player.hidden = true;
    try {
      const wav = await invoke("mic_test", { mic: settings.mic_device || "" });
      player.src = fileSrc(wav) + "?t=" + Date.now();
      player.hidden = false;
      player.play().catch(() => {});
      status.textContent = "Here's how you sound. Too quiet or noisy? Check the mic picked above and its level in Windows sound settings.";
    } catch (e) {
      status.textContent = "Couldn't test the mic: " + e;
    }
    btn.disabled = false;
    btn.textContent = "Test again";
  });
  return el("div", { class: "card setting" },
    el("div", { class: "about" }, el("h3", { text: "Mic test" }), status),
    el("div", { class: "pick" }, el("div", { class: "field" }, btn), player));
}

// ---------- noise suppression + gate ----------
// The "listen to yourself" monitor survives re-renders (saving re-renders the page).
let monitoring = false;
const gateText = (v) => v <= -100 ? "Off" : `${v} dB`;
function micCleanCard() {
  const gate = settings.mic_gate_db ?? -100;
  const pos = (db) => `${Math.max(0, Math.min(100, db + 100))}%`;
  const fill = el("div", { id: "mic-meter-fill", class: "meter-fill" });
  const mark = el("div", { class: "meter-mark", style: `left:${pos(gate)}`, hidden: gate <= -100 ? "" : null });
  const meter = el("div", { class: "meter", "aria-hidden": "true" }, fill, mark);
  const out = el("span", { class: "mix-val", text: gateText(gate) });
  const range = el("input", { type: "range", min: -100, max: 0, step: 1, value: gate, "aria-label": "Mic gate threshold" });
  const push = (g) => { if (monitoring) invoke("set_mic_monitor", { denoise: !!settings.noise_suppression, gate: g }).catch(() => {}); };
  range.addEventListener("input", () => {
    const g = Number(range.value);
    out.textContent = gateText(g);
    mark.hidden = g <= -100;
    mark.style.left = pos(g);
    push(g);
  });
  range.addEventListener("change", () => save({ mic_gate_db: Number(range.value) }, `Mic gate: ${gateText(Number(range.value))}`));
  range.addEventListener("dblclick", () => save({ mic_gate_db: -100 }, "Mic gate: off"));
  const status = el("p", { id: "mic-monitor-status", class: "sub", text: monitoring
    ? "You're hearing your mic as clips will record it. Talk, then drag the slider until the bar turns blue only when you speak."
    : "Hear your own mic, cleaned up, through the speakers / headphones picked above. Use headphones, or speakers will echo." });
  const listen = el("button", { class: "btn" + (monitoring ? "" : " primary"), text: monitoring ? "Stop listening" : "Listen to yourself" });
  listen.addEventListener("click", async () => {
    if (monitoring) { stopMonitor(); renderAll(); return; }
    try {
      await invoke("start_mic_monitor", { mic: settings.mic_device || "", output: settings.output_device || "",
        denoise: !!settings.noise_suppression, gate: Number(range.value) });
      monitoring = true;
    } catch (e) { toast("Couldn't start listening: " + e); }
    renderAll();
  });
  push(gate);
  const on = !!settings.noise_suppression;
  return el("div", { class: "card" },
    el("div", { class: "mix-head" },
      el("div", {}, el("h3", { text: "Clean up your mic" }),
        el("p", { class: "sub", style: "margin:0", text: "Noise suppression removes fans, keyboards and hum. The gate mutes your mic while you're not talking, like Discord's input sensitivity. Both apply to recordings at once." })),
      el("div", { class: "seg", role: "group", "aria-label": "Noise suppression" },
        [[true, "Noise suppression on"], [false, "Off"]].map(([v, label]) => el("button", {
          "aria-pressed": String(on === v),
          onclick: () => save({ noise_suppression: v }, v ? "Noise suppression on" : "Noise suppression off"),
        }, label)))),
    el("p", { class: "sub", text: on
      ? "Best for: noisy rooms and loud keyboards. Costs under 1% of one CPU core (measured 6 ms per second of audio), never the GPU."
      : "Best for: quiet rooms or a mic that already cleans itself up (e.g. NVIDIA Broadcast). Costs nothing when off." }),
    el("div", { class: "mix-row" },
      el("div", {}, el("b", { text: "Gate threshold" }), el("span", { class: "sub", text: "Sounds quieter than this are muted. Off records everything." })),
      el("div", {}, meter, range), out),
    el("div", { class: "mix-row" },
      el("div", {}, el("b", { text: "Voice channels" }), el("span", { class: "sub", text: settings.mic_mono
        ? "Mono: your voice sits in the middle, same in both ears. Best for single mics, headsets and noisy USB mics; also helps a mic that only plays in one ear."
        : "Stereo: exactly what your mic delivers. Best for a true stereo mic. A normal mic sounds the same either way." })),
      el("div", { class: "seg", role: "group", "aria-label": "Voice channels" },
        [[false, "Stereo"], [true, "Mono"]].map(([v, label]) => el("button", {
          "aria-pressed": String(!!settings.mic_mono === v),
          onclick: () => save({ mic_mono: v }, v ? "Voice: mono" : "Voice: stereo"),
        }, label)))),
    el("div", { class: "field", style: "margin-top:12px" }, listen),
    status);
}
function stopMonitor() {
  if (!monitoring) return;
  monitoring = false;
  invoke("stop_mic_monitor").catch(() => {});
}
// Models Archy fetches by itself (after an update, or the first time a feature needs one). `window.modelDl` holds the
// ones in flight ({ id: 0-1 }); a `model-dl` document event tells open dialogs. Toasts say what is happening.
window.modelDl = {};
tauri?.event.listen("model-download", (e) => {
  const { id, label, step, frac, error } = e.payload;
  const say = (t) => { toast(t); clearTimeout(toastTimer); toastTimer = setTimeout(() => ($("#toast").hidden = true), step === "progress" ? 6000 : 4000); };
  if (step === "start") { window.modelDl[id] = 0; say(`Downloading ${label}… 0 %`); }
  else if (step === "progress") { window.modelDl[id] = frac; say(`Downloading ${label}… ${Math.round(frac * 100)} %`); }
  else { delete window.modelDl[id]; say(step === "done" ? `${label} is ready` : `Couldn't download ${label}: ${error}. Archy will try again next time it opens, or open the feature and press Download`); }
  document.dispatchEvent(new CustomEvent("model-dl", { detail: { id, step, frac, error } }));
}).catch(() => {});

tauri?.event.listen("mic-level", (e) => {
  const p = e.payload || {};
  if (p.error) { stopMonitor(); toast("Listening stopped: " + p.error); renderAll(); return; }
  const fill = document.getElementById("mic-meter-fill");
  if (!fill) return;
  fill.style.width = `${Math.max(0, Math.min(100, p.db + 100))}%`;
  fill.classList.toggle("closed", !p.open);
}).catch(() => {});

function soundMixCard() {
  const separate = settings.audio_mode === "separate";
  const slider = (key, name, about, enabled, offAt0) => {
    const v = settings[key];
    const out = el("span", { class: "mix-val", text: !enabled ? "—" : offAt0 && v === 0 ? "Off" : `${v}%` });
    const range = el("input", { type: "range", min: 0, max: 200, step: 5, value: v, "aria-label": `${name} volume`, disabled: enabled ? null : "" });
    range.addEventListener("input", () => { out.textContent = offAt0 && Number(range.value) === 0 ? "Off" : `${range.value}%`; });
    range.addEventListener("change", () => save({ [key]: Number(range.value) }, `${name}: ${offAt0 && Number(range.value) === 0 ? "not recorded" : range.value + "%"}`));
    range.addEventListener("dblclick", () => { if (enabled) save({ [key]: 100 }, `${name}: 100%`); });
    return el("div", { class: "mix-row" + (enabled ? "" : " off") },
      el("div", {}, el("b", { text: name }), el("span", { class: "sub", text: about })), range, out);
  };
  const gameOnly = settings.audio_capture === "game_only";
  const capture = el("div", { class: "card" },
    el("div", { class: "mix-head" },
      el("div", {}, el("h3", { text: "What to record" }),
        el("p", { class: "sub", style: "margin:0", text: gameOnly
          ? "Game only: clips contain the game's own sound and nothing else. No Discord, no mic, no other apps, no notification sounds. Best for clean gameplay clips to post."
          : "Dynamic: the game plus every app that plays sound (Spotify, a call, your browser...), each as its own track, and your mic. Best for clips that include the whole moment. Untick apps below to leave them out." })),
      el("div", { class: "seg", role: "group", "aria-label": "What to record" },
        [["dynamic", "Dynamic"], ["game_only", "Game only"]].map(([m, label]) => el("button", {
          "aria-pressed": String((settings.audio_capture || "dynamic") === m),
          onclick: () => save({ audio_capture: m }, m === "game_only" ? "Recording only the game's sound" : "Recording the game and other apps"),
        }, label)))));
  if (gameOnly) return capture;
  return el("div", {}, capture, el("div", { class: "card" },
    el("div", { class: "mix-head" },
      el("div", {}, el("h3", { text: "Sound in your clips" }),
        el("p", { class: "sub", style: "margin:0", text: separate
          ? "Each source at its own volume. The main volume is off. A source at 0% isn't recorded at all, so 0% on your mic keeps it out of clips."
          : "One volume for everything: game, friends, your mic and other apps. To change one of them on its own, pick Each source." })),
      el("div", { class: "seg", role: "group", "aria-label": "How to set the sound" },
        [["main", "One volume"], ["separate", "Each source"]].map(([m, label]) => el("button", {
          "aria-pressed": String((settings.audio_mode || "main") === m),
          onclick: () => save({ audio_mode: m }, m === "separate" ? "Each source at its own volume" : "One volume for everything"),
        }, label)))),
    slider("volume_everything", "Main volume", "Everything you heard, plus your mic", !separate, false),
    el("div", { class: "mix-sub", text: "Each source" }),
    slider("volume_game", "Game", "Only the game's sound", separate, true),
    slider("volume_discord", "Discord", "Your friends in voice chat", separate, true),
    slider("volume_mic", "Microphone", "Your voice", separate, true),
    el("p", { class: "sub", style: "margin-top:12px", text: (separate || settings.record_stems
      ? "Clips always have one mixed track that every player plays, plus the game, Discord and your mic as separate tracks you can rebalance later in the editor."
      : "Clips have one mixed track (separate tracks are off below).") + " Double-click a slider to reset it to 100%." })));
}

// A 0-200% volume slider; saves when released.
function volumeRow(key, label, desc) {
  const value = el("b", { text: `${settings[key]}%` });
  const range = el("input", { type: "range", min: 0, max: 200, step: 5, value: settings[key], "aria-label": label, class: "sl-md" });
  range.addEventListener("input", () => { value.textContent = `${range.value}%`; });
  range.addEventListener("change", () => save({ [key]: Number(range.value) }, `${label}: ${range.value}%`));
  range.addEventListener("dblclick", () => { range.value = 100; value.textContent = "100%"; save({ [key]: 100 }, `${label}: 100%`); });
  return el("div", { class: "card setting" },
    el("div", { class: "about" }, el("h3", { text: label }), el("p", { text: desc })),
    el("div", { class: "pick" }, el("div", { class: "field" }, range, value),
      el("p", { class: "sub", text: "0% is silent, 100% is normal, up to 200%. Double-click to reset." })));
}

let appVersion = "";
function aboutCard() {
  return el("div", { class: "card about-card" },
    el("div", {}, el("h3", { text: `Archy v${appVersion}` }),
      el("p", { class: "sub", text: "The version installed on this PC. Archy checks GitHub for a newer one when it starts, if \"Check for updates\" is on." })),
    el("button", { class: "btn", text: "Show the tour again", onclick: () => window.startWelcome?.() }),
    el("button", { class: "btn", text: "Check now", onclick: async () => {
      updateDialog();
    } }));
}

function renderGeneral() {
  $("#general-settings").replaceChildren(
    aboutCard(),
    onOff("start_with_windows", "Start with Windows", "Archy starts in the tray when you sign in, so clips are always ready.",
      "Never forgetting to open Archy before playing.", "Starting Archy yourself only when you want it.", false),
    onOff("tray_recording_dot", "Recording dot on the tray icon", "A small red dot on Archy's icon while a game is being recorded.",
      "Seeing at a glance that Archy is recording.", "A plain icon at all times."),
    onOff("check_updates", "Check for updates", "When Archy starts, it asks GitHub whether a newer version exists. This is the only time Archy goes online. Unless \"Update automatically\" is on, updating always asks you first.",
      "Getting fixes as soon as they're out.", "Archy never goes online; you update by downloading the installer yourself."),
    onOff("auto_update", "Update automatically", "On by default. When a newer version is out and you're not in a game, Archy downloads it, checks it against GitHub's fingerprint, installs it with no window and starts again within seconds. It waits while a game is being recorded, so a recording is never cut off. Needs \"Check for updates\".",
      "Always being on the latest version without lifting a finger.", "Updating only when you choose to (Archy asks first)."),
    onOff("project_history", "Version history for projects", "Every time you save an editor project, Archy keeps that version beside it (up to 60 per project), so you can go back to an older one or branch it into a new project, like commits on GitHub. Added videos and sounds are kept once and shared between versions, so this uses some disk space.",
      "Trying bold edits knowing you can always go back.", "Projects keep only their latest save; no extra disk space is used. Versions you already have stay."),
    onOff("discord_status", "Show Archy on your Discord status", "Your Discord profile shows Archy and the game you're clipping (just Archy when there's no game). It talks only to the Discord app on this PC. Needs the Discord desktop app open.",
      "Friends seeing what you're playing and that Archy has your back.", "Your Discord status is never touched.", false),
    logCard());
  loadLog();
}

// ---------- log viewer ----------
function logCard() {
  const box = el("pre", { id: "log-box", style: "max-height:320px;overflow:auto;white-space:pre-wrap;word-break:break-word;font:12px/1.5 ui-monospace,Consolas,monospace;background:var(--bg,#0d0f14);border:1px solid var(--line-soft,#2a2f3a);border-radius:8px;padding:10px;margin:10px 0 0;user-select:text" });
  return el("div", { class: "card" },
    el("h3", { text: "Log" }),
    el("p", { class: "sub", text: "What Archy did: games it recorded, clips it saved, voice phrases it heard, and any errors. If something goes wrong, copy this and send it along when asking for help. It stays on this PC." }),
    box,
    el("div", { class: "field", style: "margin-top:10px" },
      el("button", { class: "btn", text: "Refresh", onclick: loadLog }),
      el("button", { class: "btn", text: "Copy", onclick: async () => {
        try { await navigator.clipboard.writeText($("#log-box").textContent); toast("Log copied"); }
        catch { toast("Couldn't copy; use Open folder instead"); }
      } }),
      el("button", { class: "btn", text: "Open folder", onclick: () => invoke("open_log_folder").catch((e) => toast(String(e))) })));
}

async function loadLog() {
  const box = $("#log-box");
  if (!box) return;
  try {
    const text = await invoke("read_log", { lines: 300 });
    box.textContent = text || "Nothing logged yet.";
    box.scrollTop = box.scrollHeight;
  } catch (e) { box.textContent = "Couldn't read the log: " + e; }
}

// Parakeet model for the voice detector (the same download as the Captions page).
const voiceModel = { installed: null, frac: null };

async function loadVoiceModel() {
  try { voiceModel.installed = !!(await invoke("captions_status")).parakeet110; } catch { voiceModel.installed = false; }
  renderVoice();
}

async function downloadVoiceModel() {
  if (voiceModel.frac != null) return;
  voiceModel.frac = 0;
  renderVoice();
  try {
    const ch = new tauri.core.Channel();
    ch.onmessage = (m) => { if (m.step === "progress") { voiceModel.frac = m.frac; renderVoice(); } };
    await invoke("captions_download", { id: "parakeet110", progress: ch });
    toast("Parakeet model ready");
  } catch (e) { toast(String(e)); }
  voiceModel.frac = null;
  await loadVoiceModel();
}

function voiceEngineCard() {
  const needsModel = settings.voice_engine !== "spotter";
  const missing = voiceModel.installed === false;
  const busy = voiceModel.frac != null;
  const note = !needsModel ? null
    : busy ? el("p", { class: "sub", text: `Downloading the Parakeet model… ${Math.round(voiceModel.frac * 100)}%` })
    : missing ? el("div", {},
        el("p", { class: "sub", text: "The Parakeet model (about 104 MB) isn't downloaded yet, so Archy is still using the Keyword spotter. Download it once, on this PC; nothing is sent anywhere." }),
        el("button", { class: "btn", text: "Download the Parakeet model", onclick: downloadVoiceModel }))
    : el("p", { class: "sub", text: "Parakeet model installed." });
  const warn = needsModel ? el("p", { class: "sub", text: "Heads up: this uses a bit more CPU than the Keyword spotter, so it can cost a few FPS in a heavy game while you talk. Try it in your game and compare; the Archy log (archy.log) notes how much CPU the voice detector used each minute." }) : null;
  return el("div", {},
    settingCard({ key: "voice_engine", name: "Voice detector", rec: "spotter",
      what: "What listens for your phrase. They all run on this PC only. Changing it restarts voice listening within a second.",
      options: [
        { value: "spotter", label: "Keyword spotter", best: "Lightest on FPS. Always listening for just your phrases, but it can miss you: it caught only a few of 15 tries in our test." },
        { value: "parakeet", label: "Parakeet", best: "Catches far more (10 of 15 in our test, none by accident). It only works while you talk, then checks the words you said. It answers about half a second after you finish the phrase, and costs a bit more FPS." },
        { value: "both", label: "Spotter + Parakeet", best: "Either one hearing you clips. Costs the most CPU of the three; in our test it caught no more than Parakeet alone." },
      ] }),
    note, warn,
    el("div", { class: "card" }, el("button", { class: "btn", text: "How do I choose? Show the quick guide", onclick: () => whatsNewDialog() })));
}

// ---------- what's new guide (shown once after an update) ----------
/// The "New in this version" guide: what the three voice detectors are, how to
/// switch, and how to try them. `Show me` jumps to the card and highlights it.
function whatsNewDialog() {
  $("#upd-back")?.remove();
  const close = () => { back.remove(); };
  const step = (n, title, text) => el("li", { class: "wn-step" },
    el("span", { class: "wn-n", text: String(n) }), el("div", {}, el("b", { text: title }), el("p", { class: "sub", text })));
  const choice = (name, text) => el("li", {}, el("b", { text: name + ": " }), text);
  const showMe = () => {
    close();
    show("audio");
    // The pending save re-renders the page, so highlight after it settles.
    setTimeout(() => {
      const card = [...document.querySelectorAll("#voice-settings .setting")].find((c) => c.querySelector("h3")?.textContent === "Voice detector");
      if (!card) return;
      const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
      card.scrollIntoView({ block: "center", behavior: reduce ? "auto" : "smooth" });
      card.classList.add("flash");
      setTimeout(() => card.classList.remove("flash"), 3000);
    }, 450);
  };
  const box = el("div", { class: "upd-box", role: "dialog", "aria-modal": "true", "aria-label": "What's new" },
    el("div", { class: "upd-top" }, el("h3", { text: "New: choose how Archy hears \"clip that\"" }), el("span", { class: "sub", text: `Archy v${appVersion}` })),
    el("div", { class: "upd-body" },
      el("p", { class: "upd-big", text: "Voice clipping now has 3 detectors" }),
      el("p", { class: "sub", text: "Archy can listen for your phrase in three ways. They all run on this PC only; nothing is sent anywhere." }),
      el("ul", { class: "wn-choices" },
        choice("Keyword spotter (what you had before)", "the lightest on FPS. It can miss you, though: in our test it caught only 2 of 15 tries."),
        choice("Parakeet", "a real speech model that only works while you talk, then checks the words. It caught 10 of 15 in our test, none by accident. It clips about half a second after you finish the phrase and costs a bit more CPU, so possibly a few FPS in a heavy game."),
        choice("Spotter + Parakeet", "either one hearing you clips. It costs the most; in our test it caught no more than Parakeet alone.")),
      el("h4", { class: "wn-h", text: "How to change it" }),
      el("ol", { class: "wn-steps" },
        step(1, "Open Audio & voice", "Click it in the Settings menu on the left (or press Show me below)."),
        step(2, "Find the “Voice detector” card", "It sits between your phrases and the fine-tune slider. Click the detector you want."),
        step(3, "Download the Parakeet model (once)", "Parakeet and Spotter + Parakeet need a ~104 MB download. A button appears under the card. Until it finishes, Archy keeps using the Keyword spotter."),
        step(4, "Try it", "Scroll to “Test your voice”, read the practice paragraph, and see what Archy catches. Then play a game and see how it feels."),
        step(5, "Compare the cost", "Each minute, the Archy log (archy.log) notes how much CPU the voice detector used. Switch back any time; it applies within a second.")),
      el("p", { class: "sub", text: "Not sure? Keep the Keyword spotter. If it misses you, try Parakeet. You can open this guide again from the Voice detector card." })),
    el("div", { class: "upd-actions" },
      el("button", { class: "btn", text: "Got it", onclick: close }),
      el("button", { class: "btn primary", text: "Show me", onclick: showMe })));
  const back = el("div", { class: "upd-back", id: "upd-back" }, box);
  back.addEventListener("click", (e) => { if (e.target === back) close(); });
  back.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });
  document.body.append(back);
  box.querySelector(".primary").focus();
}

/// The guide pops up on its own at most twice in total, whatever the version. Someone who already
/// saw it before (a version is recorded) has used one of the two; new users (still in the welcome
/// tour) never get it.
const WHATS_NEW_MAX = 2;
function maybeWhatsNew() {
  if (!appVersion) return;
  const shown = Math.max(settings.whats_new_shown || 0, settings.whats_new_seen ? 1 : 0);
  if (shown >= WHATS_NEW_MAX) return;
  if (!settings.onboarded || $("#welcome")) { save({ whats_new_shown: WHATS_NEW_MAX, whats_new_seen: appVersion }, ""); return; }
  save({ whats_new_shown: shown + 1, whats_new_seen: appVersion }, "");
  whatsNewDialog();
}

function renderVoice() {
  if (voiceModel.installed === null) loadVoiceModel();
  const rows = settings.voice_phrases.map((p, i) => {
    const input = el("input", { class: "input", value: p.text, "aria-label": `Phrase ${i + 1}` });
    input.addEventListener("change", () => {
      const phrases = settings.voice_phrases.map((x, j) => (j === i ? { ...x, text: input.value.trim() } : x));
      save({ voice_phrases: phrases }, "Phrase saved");
    });
    const lengths = el("div", { class: "chips", role: "group", "aria-label": `Clip length for phrase ${i + 1}` },
      [15, 30, 60, 120, 300].map((sec) => el("button", {
        class: "chip", "aria-pressed": String(p.seconds === sec), text: lengthLabel(sec), title: ramNote(sec),
        onclick: () => save({ voice_phrases: settings.voice_phrases.map((x, j) => (j === i ? { ...x, seconds: sec } : x)) }),
      })));
    const remove = el("button", { class: "btn", text: "Remove", "aria-label": `Remove phrase ${i + 1}`,
      onclick: () => save({ voice_phrases: settings.voice_phrases.filter((_, j) => j !== i) }, "Phrase removed") });
    return el("div", { class: "row" }, el("div", { class: "field", style: "flex:1" }, input, lengths, remove));
  });
  const add = el("button", { class: "btn", text: "+ Add a phrase",
    onclick: () => save({ voice_phrases: [...settings.voice_phrases, { text: "Archy save that", seconds: 30 }] }, "Phrase added") });
  $("#voice-settings").replaceChildren(
    settingCard({ key: "voice_enabled", name: "Voice clipping", rec: true,
      what: "Say a phrase instead of pressing a key. A tiny keyword model listens to your Archy microphone for only these phrases, entirely on this PC. Nothing is sent anywhere.",
      options: [
        { value: true, label: "On", best: "Clipping without taking your hands off the game. Uses a little CPU on one efficiency core. Needs Windows' microphone access for desktop apps turned on.", f: 0 },
        { value: false, label: "Off", best: "Hotkeys only, and the microphone is never listened to.", f: 0 },
      ] }),
    el("div", { class: "card" },
      el("h3", { text: "Your phrases" }),
      el("p", { class: "sub", text: "Use 3–4 real, everyday words you wouldn't say by accident, like \"Archer clip that\". Made-up names and gamer tags can't be recognized: the voice model only knows real English words." }),
      el("div", { style: "margin-top:8px" }, rows), el("div", { style: "margin-top:12px" }, add)),
    calibrationCard(),
    settingCard({ key: "voice_sensitivity", name: "Sensitivity", rec: settings.voice_tuning ? 0 : 50,
      what: "How easily your phrase triggers a clip. Calibrating (above) finds the best setting for your voice and mic.",
      options: [
        ...(settings.voice_tuning ? [{ value: 0, label: "Calibrated",
          best: `Tuned to your voice: caught ${settings.voice_tuning.hits} of ${settings.voice_tuning.prompts} phrases and never fired while you were just talking. Recalibrate if you change mic or phrase.` }] : []),
        { value: 25, label: "Strict", best: "Loud games, music or friends talking a lot: almost never clips by accident, but you may need to repeat the phrase." },
        { value: 50, label: "Balanced", best: "Most setups, if you haven't calibrated." },
        { value: 80, label: "Loose", best: "Quiet rooms or a soft voice, if Balanced misses you. May clip on similar-sounding words." },
      ] }),
    voiceEngineCard(),
    fineTuneCard(),
    voiceTestCard());
}

// ---------- voice fine-tuning and test ----------
function fineTuneLabel(v) {
  if (v === 0) return "No change";
  const how = Math.abs(v) <= 15 ? "A little" : Math.abs(v) <= 35 ? "" : "Much";
  const text = `${how} ${v < 0 ? "stricter" : "looser"}`.trim();
  return text[0].toUpperCase() + text.slice(1) + ` (${v > 0 ? "+" : ""}${v})`;
}

function fineTuneSlider() {
  const out = el("span", { class: "ed-vol", text: fineTuneLabel(settings.voice_fine_tune) });
  const range = el("input", { type: "range", min: "-50", max: "50", step: "5", value: String(settings.voice_fine_tune), "aria-label": "Voice fine-tune" });
  range.addEventListener("input", () => (out.textContent = fineTuneLabel(Number(range.value))));
  range.addEventListener("change", () => save({ voice_fine_tune: Number(range.value) }, "Sensitivity saved"));
  return el("div", { class: "ed-slider voice-slider" },
    el("div", { class: "voice-ends" },
      el("span", { text: "Stricter: fewer accidental clips" }), el("span", { text: "Looser: hears you more easily" })),
    range, el("div", { class: "voice-value" }, out));
}

function fineTuneCard() {
  return el("div", { class: "card" },
    el("h3", { text: "Fine-tune sensitivity" }),
    el("p", { class: "sub", text: "Adjusts the choice above in small steps. If Archy clips when you didn't ask, slide toward Stricter; if it misses you, toward Looser. The test below shows the effect right away." }),
    fineTuneSlider(),
    savedTestNote());
}

// The practice paragraph, one sentence at a time: the phrase 3 times, between
// sentences full of words that sound a bit like it, which shouldn't trigger.
function testSteps(phrase) {
  return [
    ["Okay, let's start this round. Watch the left side, they always rush there.", false],
    [phrase + ".", true],
    ["That was a clean shot. The archer on the hill keeps clipping the wall, so stay low.", false],
    [phrase + ".", true],
    ["Nice, I'll archive that later. Remember to reload before you peek, and keep talking.", false],
    [phrase + "!", true],
  ];
}

// step: sentence being read; hits[i]: times it went off during sentence i.
let vtest = { running: false, step: 0, hits: [], stepAt: 0, line: "", note: "", done: false };

function testScore() {
  const steps = testSteps("");
  let caught = 0, expected = 0, falseAlarms = 0;
  steps.forEach(([, isPhrase], i) => {
    const h = vtest.hits[i] || 0;
    if (isPhrase) { expected++; if (h > 0) caught++; } else falseAlarms += h;
  });
  return { caught, expected, false_alarms: falseAlarms };
}

/// How much to trust a test result: [level, word, advice].
function confidence(r) {
  if (r.false_alarms === 0 && r.caught === r.expected) return ["good", "High", "Every phrase caught and nothing set it off by accident. You're set."];
  if (r.false_alarms === 0 && r.caught >= r.expected - 1) return ["ok", "OK", "It missed one. Slide a little toward Looser and test again, or keep it if accidental clips worry you more."];
  if (r.false_alarms > 0) return ["bad", "Low", "It went off on sentences without your phrase. Slide toward Stricter and test again."];
  return ["bad", "Low", "It missed most of your phrases. Slide toward Looser (or calibrate again) and test again."];
}

function savedTestNote() {
  const r = settings.voice_test;
  if (!r) return el("p", { class: "sub", text: "No test saved yet. Run the test below to see how much you can trust this setting." });
  const [level, word, advice] = confidence(r);
  const stale = r.sensitivity !== settings.voice_sensitivity || r.fine_tune !== settings.voice_fine_tune;
  return el("div", { class: `voice-confidence ${stale ? "stale" : level}` },
    el("b", { text: `Confidence: ${word}` }),
    el("span", { text: ` · caught ${r.caught} of ${r.expected}, ${r.false_alarms} false alarm${r.false_alarms === 1 ? "" : "s"} · tested ${when(r.when)}` }),
    el("p", { class: "sub", text: stale ? "You've changed the sensitivity since this test. Test again to check the new setting." : advice }));
}

function voiceTestCard() {
  const phrase = settings.voice_phrases[0]?.text || "";
  const calibrated = settings.voice_sensitivity === 0 && settings.voice_tuning;
  const steps = testSteps(phrase);
  const kids = [
    el("h3", { text: "Test it" }),
    el("p", { class: "sub", text: (calibrated ? "" : "Calibrate first (above) for the best starting point. ") +
      "Read each sentence out loud at your normal gaming volume, then press Next. Three of them are your phrase; the others have similar-sounding words that shouldn't set it off. No clips are saved while testing." }),
  ];
  if (vtest.running || vtest.done) {
    kids.push(el("ol", { class: "voice-steps" }, steps.map(([text, isPhrase], i) => {
      const h = vtest.hits[i] || 0;
      const past = vtest.done || i < vtest.step;
      const mark = !past ? "" : isPhrase ? (h ? "✓ caught" : "✗ missed") : (h ? `✗ went off${h > 1 ? ` ${h}×` : ""}` : "✓ quiet");
      const ok = isPhrase ? h > 0 : h === 0;
      return el("li", { class: (i === vtest.step && !vtest.done ? "now " : "") + (isPhrase ? "phrase " : "") + (past ? (ok ? "ok" : "bad") : "") },
        el("span", { text }), mark ? el("small", { text: mark }) : null);
    })));
  }
  if (vtest.line) kids.push(el("div", { class: "voice-line", text: vtest.line }));
  if (vtest.done) {
    const r = testScore();
    const [level, word, advice] = confidence(r);
    kids.push(el("div", { class: `voice-confidence ${level}` },
      el("b", { text: `Confidence: ${word}` }),
      el("span", { text: ` · caught ${r.caught} of ${r.expected}, ${r.false_alarms} false alarm${r.false_alarms === 1 ? "" : "s"}` }),
      el("p", { class: "sub", text: advice })));
  }
  if (vtest.note) kids.push(el("p", { class: "sub", text: vtest.note }));
  if (vtest.running || vtest.done) kids.push(fineTuneSlider());
  const buttons = [];
  if (vtest.running && !vtest.done) {
    buttons.push(el("button", { class: "btn primary", text: vtest.step === steps.length - 1 ? "Finish" : "Next", onclick: nextTestStep }),
      el("button", { class: "btn", text: "Start over", onclick: restartTest }),
      el("button", { class: "btn", text: "Stop", onclick: stopVoiceTest }));
  } else if (vtest.done) {
    buttons.push(el("button", { class: "btn primary", text: "Save result", onclick: saveTestResult }),
      el("button", { class: "btn", text: "Test again", onclick: () => (vtest.running ? restartTest() : runVoiceTest()) }));
    if (vtest.running) buttons.push(el("button", { class: "btn", text: "Stop", onclick: stopVoiceTest }));
  } else {
    buttons.push(el("button", { class: "btn primary", text: "Start test", disabled: !phrase || calib.running ? "" : null, onclick: runVoiceTest }));
  }
  kids.push(el("div", { class: "field", style: "margin-top:12px" }, buttons));
  return el("div", { class: "card" }, ...kids);
}

function nextTestStep() {
  const last = testSteps("").length - 1;
  if (vtest.step >= last) { finishTest(); return; }
  vtest.step++;
  vtest.stepAt = performance.now();
  vtest.line = "";
  renderVoice();
}

function finishTest() {
  vtest.done = true;
  vtest.line = "";
  renderVoice();
}

function restartTest() {
  vtest = { ...vtest, step: 0, hits: [], stepAt: performance.now(), line: "Listening. Read the first sentence.", note: "", done: false };
  renderVoice();
}

function saveTestResult() {
  const r = testScore();
  save({ voice_test: { ...r, sensitivity: settings.voice_sensitivity, fine_tune: settings.voice_fine_tune, when: Date.now() } }, "Test result saved");
  vtest.note = "Saved. It shows next to the sensitivity slider above.";
}

async function runVoiceTest() {
  if (vtest.running || calib.running) return;
  vtest = { running: true, step: 0, hits: [], stepAt: performance.now(), line: "Starting the microphone…", note: "", done: false };
  renderVoice();
  const progress = new tauri.core.Channel();
  progress.onmessage = (m) => {
    if (m.step === "ready") { vtest.line = "Listening. Read the first sentence."; renderVoice(); }
    else if (m.step === "heard") {
      if (vtest.done) return;
      // A phrase is heard a moment after it's said: right after Next, it belongs
      // to the sentence just finished if that was the phrase and it had no hit yet.
      let i = vtest.step;
      const steps = testSteps("");
      if (i > 0 && performance.now() - vtest.stepAt < 1500 && steps[i - 1][1] && !vtest.hits[i - 1]) i -= 1;
      vtest.hits[i] = (vtest.hits[i] || 0) + 1;
      vtest.line = steps[i][1] ? "Heard it ✓" : "It went off, but that sentence didn't have your phrase";
      renderVoice();
    } else if (m.step === "retuned") {
      vtest = { ...vtest, step: 0, hits: [], stepAt: performance.now(), done: false, note: "", line: "New sensitivity in use. Read from the first sentence again." };
      renderVoice();
    } else if (m.step === "error") { vtest.running = false; vtest.line = "The test couldn't run"; vtest.note = m.message; renderVoice(); }
  };
  try { await invoke("test_voice", { progress }); }
  catch (e) { if (vtest.running && String(e) !== "stopped") { vtest.line = "The test stopped"; vtest.note = String(e); } }
  vtest.running = false;
  renderVoice();
}

async function stopVoiceTest() {
  vtest.running = false;
  try { await invoke("stop_calibration"); } catch {}
  if (!vtest.done) vtest = { running: false, step: 0, hits: [], stepAt: 0, line: "", note: "", done: false };
  renderVoice();
}

// ---------- voice calibration ----------
// User-paced: hold a button (or Space) while saying the phrase, so there's no
// timer to race. Each take is checked at once; then two look-alike sentences
// show what must NOT trigger; then Archy picks the best setting.
// Lives outside the settings so a redraw mid-run keeps its progress.
const CAL_TAKES = 5;
const CAL_MIN = 3;
const CAL_SENTENCES = [
  "The archer on the hill keeps clipping the wall, so stay low.",
  "Nice, I'll archive that later. Remember to reload before you peek.",
];
let calib = { running: false, ready: false, takes: [], talked: 0, holding: false, stage: "", line: "", sub: "", result: null };

function calibrationCard() {
  const phrase = settings.voice_phrases[0]?.text || "";
  const t = settings.voice_tuning;
  const learnedNote = t && t.phrase === phrase && t.learned?.length
    ? el("p", { class: "sub", text: `Archy has learned ${t.learned.length} way${t.learned.length === 1 ? "" : "s"} you say "${phrase}".` })
    : null;
  const kids = [
    el("h3", { text: "Calibrate to your voice" }),
    el("p", { class: "sub", text: `About a minute, at your own pace. 1) Hold the button and say "${phrase}", 5 times. 2) Hold it and read two sentences that sound a bit like it. Archy then picks the setting that hears you best without going off by accident. Uses the microphone chosen above; nothing leaves this PC.` }),
    learnedNote,
  ];
  if (calib.running) kids.push(...calibrationSteps(phrase));
  if (calib.line) kids.push(el("div", { class: "calib-line", text: calib.line }));
  if (calib.sub) kids.push(el("p", { class: "sub", text: calib.sub }));
  kids.push(el("div", { class: "field", style: "margin-top:12px" }, calib.running
    ? el("button", { class: "btn", text: "Stop", onclick: stopCalibration })
    : el("button", { class: "btn primary", text: calib.result ? "Calibrate again" : "Start calibrating", disabled: !phrase || vtest.running ? "" : null, onclick: () => runCalibration(phrase) })));
  return el("div", { class: "card" }, ...kids);
}

function calibrationSteps(phrase) {
  const out = [];
  // Live mic meter, updated in place (not by redrawing the page).
  calib.meter = el("i");
  out.push(el("div", { class: "calib-meter-row" }, el("span", { text: "Mic" }), el("div", { class: "calib-meter" }, calib.meter)));
  if (!calib.ready) { out.push(el("p", { class: "sub", text: "Starting the microphone…" })); return out; }
  if (calib.stage === "analyzing") return out;
  const talking = calib.stage === "talk";
  const done = calib.takes.length;
  out.push(el("div", { class: "calib-step" + (talking ? " past" : "") },
    el("b", { text: `1. Say "${phrase}"` }),
    el("div", { class: "calib-dots" }, Array.from({ length: CAL_TAKES }, (_, i) => {
      const t = calib.takes[i];
      const state = i >= done ? "" : t == null ? "wait" : t ? "ok" : "miss";
      return el("span", {
        class: state,
        text: { "": String(i + 1), wait: "…", ok: "✓", miss: "✗" }[state],
        title: { "": "", wait: "Checking…", ok: "Heard", miss: "Not heard at the Balanced setting (calibration still learns from it)" }[state],
      });
    }))));
  if (talking) {
    const n = Math.min(calib.talked, CAL_SENTENCES.length - 1);
    out.push(el("div", { class: "calib-step" },
      el("b", { text: `2. Read this sentence (${calib.talked + 1} of ${CAL_SENTENCES.length})` }),
      el("p", { class: "calib-sentence", text: CAL_SENTENCES[n] })));
  }
  const hold = el("button", { class: "btn primary calib-hold" + (calib.holding ? " on" : ""),
    text: calib.holding ? "Listening… let go when you're done" : talking ? "Hold to read it (or hold Space)" : "Hold to say it (or hold Space)" });
  hold.addEventListener("pointerdown", (e) => { hold.setPointerCapture(e.pointerId); holdStart(hold); });
  hold.addEventListener("pointerup", () => holdEnd(hold));
  hold.addEventListener("pointercancel", () => holdEnd(hold));
  const row = [hold];
  if (!talking && done) row.push(el("button", { class: "btn", text: "Redo last", onclick: () => invoke("calibration_input", { command: "undo" }).catch(() => {}) }));
  if (!talking && done >= CAL_MIN && done < CAL_TAKES) row.push(el("button", { class: "btn", text: "That's enough, next", onclick: () => { calib.stage = "talk"; calib.line = ""; calib.sub = ""; renderVoice(); } }));
  out.push(el("div", { class: "field calib-actions" }, row));
  return out;
}

function holdStart(button) {
  if (!calib.running || !calib.ready || calib.holding || calib.stage === "analyzing") return;
  calib.holding = true;
  button.classList.add("on");
  button.textContent = "Listening… let go when you're done";
  invoke("calibration_input", { command: calib.stage === "talk" ? "talk" : "take" }).catch(() => {});
}

function holdEnd(button) {
  if (!calib.holding) return;
  calib.holding = false;
  button?.classList.remove("on");
  invoke("calibration_input", { command: "stop" }).catch(() => {});
}

// Space works like the button while calibrating (not while typing).
// Every Space press is swallowed while calibrating: a held key repeats, and each
// repeat would otherwise scroll the page (or "click" whatever button has focus).
const calibSpace = (e) => e.code === "Space" && calib.running && view === "audio"
  && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName);
document.addEventListener("keydown", (e) => {
  if (!calibSpace(e)) return;
  e.preventDefault();
  if (!e.repeat) holdStart(document.querySelector(".calib-hold") || { classList: { add() {} }, set textContent(_) {} });
});
document.addEventListener("keyup", (e) => {
  if (!calibSpace(e)) return;
  e.preventDefault();
  holdEnd(document.querySelector(".calib-hold"));
});

function showCalib(line, sub = "") {
  calib.line = line;
  calib.sub = sub;
  renderVoice();
}

async function stopCalibration() {
  calib.cancelled = true;
  try { await invoke("stop_calibration"); } catch { /* already finished */ }
}

async function runCalibration(phrase) {
  if (calib.running) return;
  calib = { running: true, cancelled: false, ready: false, takes: [], talked: 0, holding: false, stage: "takes", line: "", sub: "", result: null };
  renderVoice();
  const progress = new tauri.core.Channel();
  progress.onmessage = (m) => {
    if (m.step === "level") {
      if (calib.meter) calib.meter.style.width = `${Math.round(Math.min(1, m.v * 3) * 100)}%`;
      return;
    }
    if (m.step === "ready") { calib.ready = true; showCalib("", "Hold the button, say your phrase the way you would in a game, then let go."); }
    else if (m.step === "take") {
      // Listed at once; whether it was heard arrives a moment later ("checked").
      calib.takes[m.n - 1] = m.heard;
      calib.takes.length = m.n;
      if (m.n >= CAL_TAKES) { calib.stage = "talk"; showCalib("", "Now two sentences that shouldn't set it off. Read each one normally."); }
      else showCalib(`Take ${m.n} saved`, "");
    } else if (m.step === "checked") {
      if (m.n <= calib.takes.length) calib.takes[m.n - 1] = m.heard;
      if (calib.stage === "takes" && m.n === calib.takes.length) {
        showCalib(m.heard ? `Heard it (${m.n} of ${CAL_TAKES})` : `Take ${m.n} saved`,
          m.heard ? "" : "Not heard at the Balanced setting yet. That's fine: calibration learns how you say it. Keep going.");
      } else renderVoice();
    } else if (m.step === "undone") { calib.takes.length = m.n; showCalib("Last take removed", ""); }
    else if (m.step === "talked") {
      calib.talked += 1;
      if (calib.talked >= CAL_SENTENCES.length) {
        calib.stage = "analyzing";
        invoke("calibration_input", { command: "analyze" }).catch(() => {});
      }
      renderVoice();
    } else if (m.step === "analyzing") showCalib("Finding your setting…", "Testing settings on your recording. About 30 seconds; you can play meanwhile.");
    else if (m.step === "error") { calib.running = false; showCalib("Calibration didn't finish", m.message); window.welcomeAfterCalibration?.(); }
    else if (m.step === "done") {
      calib.running = false;
      calib.result = m;
      if (m.hits >= Math.min(CAL_MIN, m.prompts)) {
        const learned = m.learned?.length ? ` Learned ${m.learned.length} way${m.learned.length === 1 ? "" : "s"} you say it.` : "";
        window.welcomeAfterCalibration?.();
        showCalib(`Done: caught ${m.hits} of ${m.prompts}`, `No false alarms on the look-alike sentences.${learned} Archy uses this now (Sensitivity: Calibrated). Run the test below to check it.`);
        save({ voice_sensitivity: 0, voice_fine_tune: 0, voice_tuning: { score: m.score, paths: m.paths, threshold: m.threshold, hits: m.hits, prompts: m.prompts, phrase, learned: m.learned || [] } }, "Voice calibrated");
      } else {
        showCalib(`Only caught ${m.hits} of ${m.prompts}`, "Nothing was changed. Check the mic meter moves when you talk, hold the button for the whole phrase, and say it clearly. A phrase with longer, clearer words also helps.");
      }
    }
  };
  try {
    await invoke("calibrate_voice", { phrase, mic: settings.mic_device || "", progress });
  } catch (e) {
    calib.running = false;
    if (calib.cancelled) showCalib("", "");
    else showCalib("Calibration didn't finish", String(e));
  }
}

// ---------- appearance ----------
const lookOf = (s) => ({ theme: s.theme, accent: s.accent, density: s.density, reduce_motion: s.reduce_motion });
function applySettingsLook() { if (settings) applyLook(lookOf(settings)); }
window.matchMedia("(prefers-color-scheme: light)").addEventListener("change", applySettingsLook);

/// Sun/moon on the rail: flips between light and dark (from "system" too).
$("#theme-btn").addEventListener("click", () => {
  const now = document.documentElement.dataset.theme;
  const next = now === "dark" ? "light" : "dark";
  settings.theme = next;
  applySettingsLook(); // at once, before the save round-trip
  save({ theme: next }, next === "dark" ? "Dark mode" : "Light mode");
});

function renderAppearance() {
  const pick = (patch, msg) => { Object.assign(settings, patch); applySettingsLook(); save(patch, msg); };
  // Window-only choices (never reach the recorder): kept in the window's own storage by theme.js.
  const ui = (patch, msg, redo) => { setUi(patch); if (redo) { $("#clips").dataset.key = ""; renderClips(); } renderAppearance(); toast(msg); };
  const seg = (label, cur, opts, onpick) => el("div", { class: "seg", role: "group", "aria-label": label },
    opts.map(([v, text]) => el("button", { "aria-pressed": String(String(cur) === String(v)), text, onclick: () => onpick(v, text) })));
  const u = uiPrefs, dark = settings.theme === "dark";
  const AC = [["Core", [["Blue", "#4D8DFF"], ["Sky", "#38BDF8"], ["Cyan", "#22D3EE"], ["Teal", "#2EC4A6"], ["Green", "#3DDC84"], ["Lime", "#A3E635"]]],
    ["Warm", [["Yellow", "#FACC15"], ["Amber", "#FFB020"], ["Orange", "#FF9F43"], ["Red", "#F25555"], ["Rose", "#FF6B8A"], ["Pink", "#F472B6"]]],
    ["Cool", [["Violet", "#8B7CFF"], ["Purple", "#A855F7"], ["Fuchsia", "#D946EF"], ["Indigo", "#6366F1"], ["Navy", "#3B6FE0"], ["Ice", "#9CC9FF"]]],
    ["Soft", [["Mint", "#7EE7C4"], ["Peach", "#FFB48A"], ["Coral", "#FF7F6B"], ["Lilac", "#C4B5FD"], ["Sand", "#D9C7A3"], ["Silver", "#C3CAD6"]]]];
  const customOn = /^#[0-9a-f]{6}$/i.test(u.accent_hex);
  const curHex = customOn ? u.accent_hex.toUpperCase() : "#4D8DFF";
  const LIB = [["grid", "Grid"], ["list", "List"], ["table", "Table"], ["latest", "Latest"]];
  const sec = (t, ...rows) => el("div", { class: "lsec" }, el("h3", { text: t }), ...rows);
  const set = (t, d, ctl) => el("div", { class: "lset" }, el("div", {}, el("b", { text: t }), el("small", { text: d })), ctl);
  const tcard = (value, title, on, onclick) => el("button", { class: "tcard", role: "radio", "aria-checked": String(on), onclick },
    el("i", { style: value === "system" ? "background:linear-gradient(90deg,#f4f5f7 50%,#0d0f13 50%)" : `background:linear-gradient(90deg,${value === "light" ? "#fff" : value === "oled" ? "#08090b" : "#14171d"} 0 22%,${value === "light" ? "#f4f5f7" : value === "oled" ? "#000" : "#0d0f13"} 22%)` }), el("span", { text: title }));
  const acBtn = ([name, hex]) => el("button", { class: "ac", role: "radio", "aria-checked": String(curHex === hex), title: name, onclick: () => (hex === "#4D8DFF" ? (setUi({ accent_hex: "" }), pick({ accent: "blue" }, "Blue accent"), renderAppearance()) : ui({ accent_hex: hex }, `${name} accent`)) },
    el("i", { style: `background:${hex}` }), name);
  const panel = [
    sec("Theme", el("div", { class: "lset col" }, el("div", { class: "themes", role: "radiogroup", "aria-label": "Theme" },
      tcard("dark", "Dark", dark && !u.oled, () => { setUi({ oled: false }); pick({ theme: "dark" }, "Dark theme"); renderAppearance(); }),
      tcard("oled", "OLED", dark && u.oled, () => { setUi({ oled: true }); pick({ theme: "dark" }, "OLED theme"); renderAppearance(); }),
      tcard("light", "Light", settings.theme === "light", () => pick({ theme: "light" }, "Light theme")),
      tcard("system", "System", settings.theme === "system", () => pick({ theme: "system" }, "System theme"))),
      el("small", { text: "OLED is pure black, best on OLED screens. System follows Windows. The sun/moon button on the left switches any time." }))),
    sec("Accent colour", el("div", { class: "lset col" },
      el("div", {}, el("b", { text: "Pick a colour" }), el("small", { text: "Used for buttons, selected items and highlights. 24 presets, or make your own." })),
      ...AC.map(([g, l]) => el("div", { class: "stack" }, el("div", { class: "gh", text: g }), el("div", { class: "accents", role: "radiogroup", "aria-label": g + " accents" }, l.map(acBtn)))),
      el("div", { class: "gh", text: "Custom" }),
      el("div", { class: "cust" }, el("input", { type: "color", value: curHex, "aria-label": "Custom accent colour", onchange: (e) => ui({ accent_hex: e.target.value }, "Custom accent") }), el("span", { class: "pill", text: curHex })))),
    sec("Layout",
      set("Clip library layout", "How Clips lists your videos. Grid browses, List shows names, Table fits big libraries, Latest puts the newest clip on top.",
        seg("Clip library layout", u.library, LIB, (v, t) => ui({ library: v }, `${t} layout`, true))),
      set("Thumbnail size", "Bigger thumbnails show more detail, smaller fit more per row.",
        seg("Thumbnail size", u.thumb, [[180, "Small"], [240, "Medium"], [320, "Large"]], (v, t) => ui({ thumb: Number(v) }, `${t} thumbnails`))),
      set("Clip details", "Show the date under each clip. Off gives a cleaner library.",
        seg("Clip details", u.meta, [["on", "Show"], ["off", "Hide"]], (v, t) => ui({ meta: v }, `${t} clip details`))),
      set("Clip buttons", "Icons keep each clip tidy (hover for the name). Words show the full label.",
        seg("Clip buttons", u.actions, [["icons", "Icons"], ["text", "Words"]], (v, t) => ui({ actions: v }, `${t} on clip buttons`)))),
    sec("Style",
      set("Corner radius", "How round cards and buttons are. 0 is sharp, 16 is soft.",
        seg("Corner radius", u.radius, [[0, "Sharp"], [4, "4"], [8, "8"], [12, "12"], [16, "Soft"]], (v) => ui({ radius: Number(v) }, `Corners ${v}px`))),
      set("Density", "Roomy has more space. Compact fits more on screen.",
        seg("Density", u.density, [["compact", "Compact"], ["cozy", "Cozy"], ["roomy", "Roomy"]],
          (v, t) => { setUi({ density: v }); pick({ density: v === "compact" ? "compact" : "comfortable" }, `${t} spacing`); renderAppearance(); })),
      set("Icon weight", "Thin looks refined, bold reads faster.",
        seg("Icon weight", u.icons, [[1.3, "Thin"], [1.6, "Regular"], [2, "Bold"]], (v, t) => ui({ icons: Number(v) }, `${t} icons`))),
      set("Font", "Only fonts already on Windows, so nothing is downloaded.",
        seg("Font", u.font, [["grotesk", "Grotesk"], ["inter", "Inter"], ["system", "Segoe UI"], ["bahnschrift", "Bahnschrift"], ["calibri", "Calibri"], ["cascadia", "Cascadia Mono"]], (v) => ui({ font: v }, "Font changed"))),
      set("UI size", "Scales the whole window.",
        seg("UI size", u.scale, [[90, "90%"], [100, "100%"], [115, "115%"], [130, "130%"]], (v) => ui({ scale: Number(v) }, `UI size ${v}%`))),
      set("Motion", "None turns animations off. Subtle is quick fades. Full adds hover lift. Recording is never affected.",
        seg("Motion", u.motion, [["none", "Off"], ["subtle", "Subtle"], ["full", "Full"]],
          (v, t) => { setUi({ motion: v }); pick({ reduce_motion: v === "none" }, `${t} motion`); renderAppearance(); })),
      set("Hover preview", "Home clips play a short silent loop when you rest the mouse on them. Off means zero video decoding in the window.",
        seg("Hover preview", u.hover_preview, [["on", "On"], ["off", "Off"]], (v, t) => { stopPreview(); ui({ hover_preview: v }, `Hover preview ${t.toLowerCase()}`); }))),
  ];
  $("#appearance-settings").replaceChildren(...panel);
}

function renderExplorer() {
  const on = uiPrefs.one_click_play === "on";
  const btn = el("div", { class: "seg", role: "group", "aria-label": "One-click play" },
    ...[["off", "Off"], ["on", "On"]].map(([v, text]) => el("button", { "aria-pressed": String(uiPrefs.one_click_play === v), text,
      onclick: () => { setUi({ one_click_play: v }); renderExplorer(); toast(`One-click play ${text.toLowerCase()}`); } })));
  $("#explorer-settings").replaceChildren(el("div", { class: "lsec" }, el("h3", { text: "Playing clips" }),
    el("div", { class: "lset" },
      el("div", {}, el("b", { text: "One-click play" }),
        el("small", { text: on ? "One click on a clip plays it, on Home and Clips. Right-click or the buttons on the right still work." : "Off: one click selects a clip and double-click plays it. Turn on to play with a single click, on Home and Clips." })),
      btn)));
}

function renderAll() {
  renderExplorer();
  renderSounds();
  renderAppearance();
  renderRecording();
  renderGames();
  renderStorage();
  renderHotkeys();
  renderAudio();
  renderGeneral();
}

// ---------- updates ----------
// ---------- updates ----------
let knownUpdate = null;

/// Light Markdown for release notes: headings, bold and bullet lists, as plain text nodes.
function notesView(md) {
  const box = el("div", { class: "upd-notes" });
  let list = null;
  for (const raw of md.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) { list = null; continue; }
    const strong = (t) => t.split(/\*\*(.+?)\*\*/).map((part, i) => (i % 2 ? el("b", { text: part }) : part));
    if (line.startsWith("#")) { list = null; box.append(el("h4", { text: line.replace(/^#+\s*/, "") })); }
    else if (/^[-*]\s/.test(line)) { if (!list) box.append(list = el("ul")); list.append(el("li", {}, ...strong(line.slice(2)))); }
    else { list = null; box.append(el("p", {}, ...strong(line))); }
  }
  return box;
}

function setUpdateDot(on) { $("#update-btn")?.classList.toggle("has-update", !!on); }

/// Rail update button: idle / checking (pulses) / latest (green check).
const UPD = { idle: ["Check for updates", "download"], checking: ["Checking…", "download"], latest: ["Up to date", "check"] };
function setUpd(state) {
  const b = $("#update-btn");
  if (!b) return;
  const [text, icon] = UPD[state];
  const t = `${text}${appVersion ? ` · v${appVersion}` : ""}`;
  b.title = t; b.setAttribute("aria-label", t);
  b.classList.toggle("checking", state === "checking");
  b.classList.toggle("latest", state === "latest");
  b.replaceChildren(ico(icon));
}

/// The update dialog. `u`: an update already found (opens straight to it);
/// otherwise it checks first.
async function updateDialog(u = null) {
  $("#upd-back")?.remove();
  const body = el("div", { class: "upd-body" });
  const actions = el("div", { class: "upd-actions" });
  const close = () => back.remove();
  const box = el("div", { class: "upd-box", role: "dialog", "aria-modal": "true", "aria-label": "Updates" },
    el("div", { class: "upd-top" }, el("h3", { text: "Updates" }), el("span", { class: "sub", text: `You have Archy v${appVersion}` })),
    body, actions);
  const back = el("div", { class: "upd-back", id: "upd-back" }, box);
  back.addEventListener("click", (e) => { if (e.target === back) close(); });
  back.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });
  document.body.append(back);
  const show = (kids, buttons) => { body.replaceChildren(...kids); actions.replaceChildren(...buttons); };
  const closeBtn = (label = "Close") => el("button", { class: "btn", text: label, onclick: close });
  if (!u) {
    show([el("div", { class: "upd-spin" }), el("p", { text: "Checking GitHub for a newer Archy…" })], [closeBtn("Cancel")]);
    setUpd("checking");
    try { u = await invoke("check_update", { manual: true }); }
    catch (e) { setUpd("idle"); show([el("p", { class: "upd-big", text: "Couldn't check right now" }), el("p", { class: "sub", text: `${e}. Are you online?` })], [el("button", { class: "btn", text: "Try again", onclick: () => updateDialog() }), closeBtn()]); return; }
    if (!back.isConnected) return;
    if (!u) {
      knownUpdate = null; setUpdateDot(false); setUpd("latest");
      show([el("p", { class: "upd-big", text: "You're up to date" }), el("p", { class: "sub", text: `Archy v${appVersion} is the newest version.` })], [closeBtn()]);
      return;
    }
  }
  knownUpdate = u; setUpdateDot(true); setUpd("idle");
  const status = el("p", { class: "sub" });
  const bar = el("div", { class: "upd-bar", hidden: true }, el("div", { class: "upd-fill" }));
  const fill = bar.firstChild;
  const mb = (n) => (n / 1048576).toFixed(1);
  const install = el("button", { class: "btn primary", text: "Install now", onclick: async () => {
    install.disabled = true;
    bar.hidden = false; fill.style.width = "0%"; fill.classList.add("indeterminate");
    status.textContent = "Starting the download…";
    let last = { t: performance.now(), done: 0 }, rate = 0;
    const poll = setInterval(async () => {
      let p; try { p = await invoke("update_progress"); } catch { return; }
      if (p.phase === "verifying") { fill.style.width = "100%"; fill.classList.remove("indeterminate"); status.textContent = "Checking the download against GitHub's fingerprint…"; return; }
      if (p.phase !== "downloading") return;
      const now = performance.now(), dt = (now - last.t) / 1000;
      if (dt >= 1) { const inst = (p.done - last.done) / dt; rate = rate ? rate * 0.7 + inst * 0.3 : inst; last = { t: now, done: p.done }; }
      if (p.total > 0) {
        fill.classList.remove("indeterminate");
        fill.style.width = `${Math.min(100, (p.done / p.total) * 100).toFixed(1)}%`;
        const left = rate > 1024 ? Math.ceil((p.total - p.done) / rate) : 0;
        const eta = left ? ` · about ${left >= 90 ? `${Math.ceil(left / 60)} min` : `${left} s`} left` : "";
        status.textContent = `Downloading ${mb(p.done)} of ${mb(p.total)} MB${rate > 1024 ? ` · ${(rate / 1048576).toFixed(2)} MB/s` : ""}${eta}`;
      } else status.textContent = `Downloading ${mb(p.done)} MB…`;
    }, 500);
    try {
      await invoke("install_update", { silent: true });
      clearInterval(poll); fill.style.width = "100%"; fill.classList.remove("indeterminate");
      status.textContent = "Installing. Archy will be back in a moment on the new version; your clips and settings are kept.";
      toast("Updating Archy, back soon");
    } catch (err) { clearInterval(poll); bar.hidden = true; status.textContent = `Update failed: ${err}`; install.disabled = false; install.textContent = "Try again"; }
  } });
  show([
    el("p", { class: "upd-big", text: `Archy ${u.version} is available` }),
    u.notes ? notesView(u.notes) : el("p", { class: "sub", text: "Fixes and improvements." }),
    el("a", { href: "#", class: "sub", text: "Open the release page", onclick: (e) => { e.preventDefault(); invoke("open_release_page", { url: u.page }).catch((err) => toast(String(err))); } }),
    bar,
    status,
  ], [
    el("button", { class: "btn", text: "Skip this version", onclick: () => { save({ skipped_version: u.version }, `Won't ask about ${u.version} again`); knownUpdate = null; setUpdateDot(false); close(); } }),
    closeBtn("Later"),
    install,
  ]);
}

/// Quiet check: on opening Archy (shows the dialog when there's something new)
/// and every 6 hours while it stays open (just the dot on the sidebar button).
async function checkUpdate(openDialog = true) {
  let u = null;
  try { u = await invoke("check_update", { manual: false }); } catch { return; }
  if (!u) { if (!knownUpdate) setUpd("latest"); return; }
  const fresh = !knownUpdate || knownUpdate.version !== u.version;
  knownUpdate = u;
  setUpdateDot(true);
  if (settings?.auto_update) {
    // Fully silent: no toast, no dialog. A failure is in the log and the manual button still works.
    try { await invoke("auto_update_now"); } catch (e) { console.warn("automatic update:", String(e)); }
    return;
  }
  // Never put the banner over a game: the sidebar dot is enough while recording.
  let busy = false; try { busy = await invoke("is_recording"); } catch {}
  if (busy) return;
  if (openDialog) updateDialog(u);
  else if (fresh) toast(`Archy ${u.version} is available: click Check for updates`);
}
setInterval(() => checkUpdate(false), 6 * 60 * 60 * 1000);

// Loads a clip's thumbnail once its card is (nearly) visible, a few at a time
// so making new ones never holds the window up. Cached ones come back at once.
const thumbQueue = [];
let thumbsBusy = 0;
function pumpThumbs() {
  while (thumbsBusy < 3 && thumbQueue.length) {
    const img = thumbQueue.shift();
    if (!img.isConnected) continue;
    thumbsBusy++;
    invoke("clip_thumb", { path: img.dataset.clip })
      .then((p) => { img.src = fileSrc(p); img.onload = () => img.classList.add("ready"); })
      .catch(() => img.classList.add("none"))
      .finally(() => { thumbsBusy--; pumpThumbs(); });
  }
}
const thumbObserver = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    thumbObserver.unobserve(e.target);
    thumbQueue.push(e.target);
  }
  pumpThumbs();
}, { rootMargin: "300px" });

// ---------- splash: covers the first render, fades out once Home is drawn (min 800 ms so the intro reads) ----------
function hideSplash() {
  const s = document.getElementById("splash");
  if (!s) return;
  const quiet = document.documentElement.dataset.motion === "reduce";
  setTimeout(() => { s.classList.add("out"); setTimeout(() => s.remove(), quiet ? 0 : 500); }, quiet ? 0 : Math.max(0, 800 - performance.now()));
}

// ---------- start ----------
(async function start() {
  const firstClips = invoke("list_clips").catch(() => []); // starts now, in parallel with settings
  try {
    [settings, presets] = await Promise.all([invoke("get_settings"), invoke("presets")]);
  } catch (e) {
    document.body.prepend(el("p", { class: "empty", text: "Open this page from the Archy app. " + e }));
    hideSplash();
    return;
  }
  applySettingsLook();
  try { appVersion = await invoke("app_version"); } catch {}
  $("#app-version").textContent = appVersion ? `v${appVersion}` : "";
  setUpd("idle");
  $("#update-btn").addEventListener("click", () => updateDialog(knownUpdate));
  renderAll();
  refreshStatus();
  clips = await firstClips;
  clipsSig = clips.map((c) => `${c.path}|${c.bytes}|${c.modified}`).join("\n");
  renderClips();
  renderHome();
  hideSplash();
  window.maybeWelcome?.();
  maybeWhatsNew();
  loadDevices();
  checkUpdate();
  setInterval(refreshStatus, 2000);
  // Stop the pulsing dot (and its repaints) while the window is hidden, minimised or unfocused.
  const syncIdle = () => document.body.classList.toggle("idle", document.hidden || !document.hasFocus());
  for (const [t, o] of [["visibilitychange", document], ["blur", window], ["focus", window]]) o.addEventListener(t, syncIdle);
  syncIdle();
  setInterval(() => { if ((view === "clips" || view === "home") && !document.hidden) loadClips().then((changed) => changed && view === "home" && renderHome()); }, 4000);
})();


// ---------- sounds & notifications ----------
// Tones are synthesised in the window (nothing downloaded). Events tied to a real
// setting save to settings.json; the rest are kept in the window and previewed only,
// until the recorder learns to play them.
const TONES = {
  chime: [[660, 0, .12], [880, .12, .22]], rise: [[440, 0, .1], [554, .1, .1], [659, .2, .18]],
  fall: [[659, 0, .1], [554, .1, .1], [440, .2, .18]], shutter: [[1800, 0, .03], [900, .05, .05]],
  blip: [[880, 0, .07]], double: [[740, 0, .06], [740, .1, .06]], tick: [[1200, 0, .03]],
  alert: [[520, 0, .14], [390, .18, .2]], sparkle: [[988, 0, .06], [1319, .07, .06], [1568, .14, .14]],
};
let audioCtx;
function playTone(name, vol) {
  try {
    audioCtx = audioCtx || new AudioContext();
    const t0 = audioCtx.currentTime + .02;
    for (const [f, at, dur] of TONES[name] || []) {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.type = "sine"; o.frequency.value = f;
      g.gain.setValueAtTime(0, t0 + at);
      g.gain.linearRampToValueAtTime(Math.min(1, vol / 100) * .25, t0 + at + .01);
      g.gain.exponentialRampToValueAtTime(.0001, t0 + at + dur);
      o.connect(g).connect(audioCtx.destination); o.start(t0 + at); o.stop(t0 + at + dur + .02);
    }
  } catch { /* no audio device */ }
}
const SOUND_EVENTS = [
  ["clip_saved", "Clip saved", "chime", { on: "sound_on_save", vol: "clip_sound_volume", tone: "tone_clip" }],
  ["long_clip", "Long clip saved", "rise"], ["screenshot", "Screenshot saved", "shutter"],
  ["session_start", "Recording session started", "rise", { vol: "voice_sound_volume", tone: "tone_start" }],
  ["session_stop", "Session saved", "fall", { vol: "clip_sound_volume", tone: "tone_stop" }], ["bookmark", "Bookmark added", "blip"],
  ["voice", "Voice phrase heard", "double", { on: "sound_on_voice", vol: "voice_sound_volume", tone: "tone_voice" }],
  ["hotkey", "Clip key pressed", "tick", { on: "sound_on_hotkey", vol: "voice_sound_volume", tone: "tone_hotkey" }],
  ["warning", "Recording problem", "alert"], ["disk_full", "Disk almost full", "alert"], ["update", "Update ready", "sparkle"]];

function svgEl(d, stroke) {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 24 24");
  const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
  p.setAttribute("d", d);
  s.append(p);
  return s;
}
document.addEventListener("click", () => document.querySelectorAll(".snd-menu").forEach((m) => { m.hidden = true; }));

function renderSounds() {
  if (!settings) return;
  const ev = uiPrefs.events || {};
  const setEv = (id, patch) => { setUi({ events: { ...ev, [id]: { ...ev[id], ...patch } } }); renderSounds(); };
  const rows = SOUND_EVENTS.map(([id, name, def, real]) => {
    const e = { sound: def, vol: 80, on: true, ...ev[id] };
    if (real && real.tone) e.sound = settings[real.tone];
    const live = (k) => real && real[k];
    const cap = (t) => t[0].toUpperCase() + t.slice(1);
    const tri = () => svgEl("M8 5v14l11-7z");
    const menu = el("div", { class: "snd-menu", hidden: "", role: "listbox" }, Object.keys(TONES).map((t) =>
      el("div", { class: "snd-opt" + (t === e.sound ? " sel" : ""), role: "option", "aria-selected": String(t === e.sound) },
        el("button", { class: "pv", "aria-label": `Preview ${cap(t)}`, title: "Preview", onclick: (x) => { x.stopPropagation(); playTone(t, e.vol); } }, tri()),
        el("button", { class: "pick", text: cap(t), onclick: () => { real && real.tone ? save({ [real.tone]: t }, `${name}: ${cap(t)}`) : setEv(id, { sound: t }); } }))));
    const btn = el("button", { class: "snd-btn", "aria-haspopup": "listbox", "aria-label": `${name} sound: ${cap(e.sound)}`,
      onclick: (x) => { x.stopPropagation(); const open = menu.hidden; document.querySelectorAll(".snd-menu").forEach((m) => { m.hidden = true; }); menu.hidden = !open; } },
      el("span", { text: cap(e.sound) }), svgEl("M6 9l6 6 6-6", true));
    const sel = el("div", { class: "snd-pick" }, btn, menu);
    const vKey = live("vol");
    const vol = el("input", { type: "range", min: 0, max: vKey ? 200 : 100, step: 5, value: vKey ? settings[vKey] : e.vol, "aria-label": `${name} volume`, class: "sl-sm" });
    vol.addEventListener("change", () => vKey ? save({ [vKey]: Number(vol.value) }, `${name}: ${vol.value}%`) : setEv(id, { vol: Number(vol.value) }));
    const onKey = live("on");
    const enabled = onKey ? settings[onKey] : e.on;
    const active = real && real.tone && settings.custom_sounds;
    const chk = el("input", { type: "checkbox", checked: enabled ? "" : null, "aria-label": `${name} on`,
      onchange: (x) => onKey ? save({ [onKey]: x.target.checked }) : setEv(id, { on: x.target.checked }) });
    return el("div", { class: "sound-row" + (enabled ? "" : " off") },
      el("div", {}, el("b", { text: name }), el("span", { class: "sub", text: !real ? "Preview only: plays once the recorder is updated" : active ? "Plays your chosen sound" : "Plays Archy's built-in sound until \"Use my chosen sounds\" is on"  })),
      chk, sel, vol, el("button", { class: "pv-main", "aria-label": `Play ${name} sound`, title: "Play", onclick: () => playTone(e.sound, vKey ? Math.min(100, settings[vKey]) : e.vol) }, svgEl("M8 5v14l11-7z")));
  });
  $("#sounds-settings").replaceChildren(
    onOff("custom_sounds", "Use my chosen sounds", "Play the sounds picked below in the recorder, not just in this window. Off keeps Archy's original two sounds.",
      "Telling a clip, a ping and a session apart by ear.", "The original chime and blip, exactly as before.", false),
    onOff("sound_pan", "Pan sounds slightly", "Each Archy sound comes from a little to the left or right ear, alternating, never extreme.",
      "Making clip, ping and session sounds easy to tell apart, and not blend with the game.", "Every sound is centred, exactly as before.", false),
    onOff("notify_on_save", "Notification when a clip saves", "A small Windows notification with the clip's length and size.",
      "Knowing the clip saved without leaving the game.", "No pop-ups at all; check the library instead."),
    onOff("notify_on_start", "\"Archy is running\" notification", "A reminder when Archy starts that it's ready and what your hotkey is.",
      "Remembering your hotkey.", "A quieter start-up."),
    el("div", { class: "card" }, el("h3", { text: "Every moment" }),
      el("p", { class: "sub", text: "Tick to turn a moment on, pick its sound, set its volume. Rows that say Plays use the recorder; the rest are saved for the next recorder update." }),
      ...rows),
    el("p", { class: "sub", text: "Notification style, position and game-fullscreen behaviour need a recorder update and are not available yet." }));
}


// ---------- settings search (sidebar, Ctrl K) ----------
// Filters the real setting cards in place (handlers stay alive): matching cards
// show under a per-section heading, the sidebar shows hit counts.
(function settingsSearch() {
  const input = $("#settings-search"), nav = $("#settings-nav");
  if (!input || !nav) return;
  const TITLES = {};
  nav.querySelectorAll(".nav").forEach((b) => { TITLES[b.dataset.view] = b.textContent.replace(/\d+$/, "").trim(); });
  const cardsOf = (v) => [...v.querySelectorAll(".card")].filter((c) => !c.parentElement.closest(".card"));
  const empty = el("div", { class: "empty", hidden: true });
  document.querySelector(".main").append(empty);
  let from = null;
  function clear() {
    nav.classList.remove("searching");
    empty.hidden = true;
    nav.querySelectorAll(".nav").forEach((b) => { b.classList.remove("zero"); const n = b.querySelector(".n"); if (n) n.textContent = ""; });
    for (const p of SETTINGS_PAGES) {
      const v = $(`#view-${p}`);
      v?.querySelector(".sres-t")?.remove();
      v?.classList.remove("sres");
      v?.querySelector(".head")?.removeAttribute("hidden");
      if (v) cardsOf(v).forEach((c) => (c.hidden = false));
    }
  }
  function run() {
    const q = input.value.trim().toLowerCase();
    if (!q) { const was = from; from = null; if (was !== null) { clear(); show(view === "search" ? was : view); } else clear(); return; }
    if (from === null) from = SETTINGS_PAGES.includes(view) ? view : "recording";
    clear();
    nav.classList.add("searching");
    let total = 0;
    for (const p of SETTINGS_PAGES) {
      const v = $(`#view-${p}`);
      if (!v) continue;
      let hits = 0;
      for (const c of cardsOf(v)) { const ok = c.textContent.toLowerCase().includes(q); c.hidden = !ok; if (ok) hits++; }
      total += hits;
      const b = nav.querySelector(`.nav[data-view="${p}"]`);
      if (b) { b.classList.toggle("zero", !hits); b.querySelector(".n").textContent = hits || ""; }
      v.classList.add("sres");
      v.querySelector(".head")?.setAttribute("hidden", "");
      if (hits) v.prepend(el("div", { class: "t2 sres-t", text: TITLES[p] || p }));
      v.hidden = !hits;
    }
    document.querySelectorAll(".view:not(.sres)").forEach((v) => (v.hidden = true));
    view = "search";
    empty.hidden = !!total;
    if (!total) empty.replaceChildren(ico("search", 30), el("div", { class: "t2", text: `No settings match "${input.value.trim()}"` }), el("div", { class: "sub", text: 'Try a shorter word, like "mic" or "clip".' }));
  }
  input.addEventListener("input", run);
  input.addEventListener("keydown", (e) => { if (e.key === "Escape") { input.value = ""; run(); } });
  nav.querySelectorAll(".nav").forEach((b) => b.addEventListener("click", () => { if (input.value) { input.value = ""; from = null; clear(); } }));
  document.addEventListener("keydown", (e) => {
    if (!((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k")) return;
    e.preventDefault();
    if (!SETTINGS_PAGES.includes(view) && view !== "search") show("recording");
    input.focus(); input.select();
  });
})();

// ---------- drag an .mp4 onto the window to add it to the library ----------
const IMPORT_CHUNK = 8 << 20;
/// Copies one dropped video into the library in pieces (it can be gigabytes), then checks it plays.
async function importVideo(f, label) {
  const name = encodeURIComponent(f.name);
  try {
    for (let off = 0; off < f.size || off === 0; off += IMPORT_CHUNK) {
      await invoke("import_clip_chunk", await f.slice(off, off + IMPORT_CHUNK).arrayBuffer(), { headers: { "x-name": name, "x-offset": String(off) } });
      toast(`${label}Adding ${f.name}… ${Math.min(100, Math.round(((off + IMPORT_CHUNK) / Math.max(1, f.size)) * 100))}%`);
      if (f.size === 0) break;
    }
    return await invoke("import_clip_done", { name: f.name });
  } catch (e) {
    invoke("import_clip_cancel", { name: f.name }).catch(() => {});
    throw e;
  }
}
(function dragDrop() {
  let depth = 0, busy = false;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
  const set = (on) => { document.body.classList.toggle("dragging", on); document.querySelector(".dz")?.classList.toggle("over", on); };
  addEventListener("dragenter", (e) => { if (!hasFiles(e) || window.editorOpen?.() || e.target.closest?.("[data-own-drop]")) return; e.preventDefault(); depth++; set(true); });
  addEventListener("dragleave", (e) => { if (!hasFiles(e)) return; depth = Math.max(0, depth - 1); if (!depth) set(false); });
  addEventListener("dragover", (e) => { if (hasFiles(e) && !window.editorOpen?.() && !e.target.closest?.("[data-own-drop]")) e.preventDefault(); });
  addEventListener("drop", async (e) => {
    if (!hasFiles(e) || window.editorOpen?.() || e.target.closest?.("[data-own-drop]")) return; // the editor and Editing Assets take its own drops (media for the timeline)
    e.preventDefault(); depth = 0; set(false);
    const all = [...e.dataTransfer.files], vids = all.filter((x) => /\.mp4$/i.test(x.name));
    if (!vids.length) return toast("Drop an .mp4 file");
    if (busy) return toast("Still adding the last video. Wait a moment");
    busy = true;
    if (!clips.length) await loadClips();
    let added = 0, same = 0, last = null;
    try {
      for (const [i, f] of vids.entries()) {
        const label = vids.length > 1 ? `${i + 1}/${vids.length} ` : "";
        // Already in the library (same name and size): don't copy it twice.
        const dup = clips.find((x) => x.kind === "clip" && x.path.split(/[\\/]/).pop().toLowerCase() === f.name.toLowerCase() && x.bytes === f.size);
        if (dup) { same++; last = dup; continue; }
        try { last = await importVideo(f, label); added++; }
        catch (x) { toast(String(x)); }
      }
    } finally { busy = false; }
    if (added) await loadClips();
    if (added || same) {
      show("clips");
      toast(added ? `Added ${added} video${added === 1 ? "" : "s"} to your clips` : "Already in your clips");
    }
  });
})();

// ---------- Home typing banner (random quote, types then erases; paused when Home is not showing) ----------
(function typer() {
  const out = document.getElementById("typer-text");
  if (!out) return;
  // Lines come only from %APPDATA%\Archy\home-lines.md (the backend regenerates it from the starter pack if missing).
  let Q = [];
  invoke("home_lines").then((l) => { Q = l; pick(); }).catch((e) => console.error("home lines:", e));
  const quote = (s) => (s ? `“${s}”` : "");
  let last = -1, i = 0, text = "", dir = 1, wait = 0;
  const pick = () => {
    if (!Q.length) { text = ""; return; }
    let n; do n = Math.floor(Math.random() * Q.length); while (n === last && Q.length > 1);
    last = n; text = Q[n]; i = 0; dir = 1;
  };
  const rm = () => document.documentElement.dataset.motion === "reduce";
  (function tick() {
    const home = view === "home" && !document.hidden && Q.length > 0;
    if (!home) { setTimeout(tick, 600); return; }
    if (rm()) { out.textContent = quote(text); setTimeout(() => { pick(); tick(); }, 4000); return; }
    if (wait > 0) { wait--; setTimeout(tick, 60); return; }
    i += dir; out.textContent = quote(text.slice(0, i));
    if (dir === 1 && i >= text.length) { dir = -1; wait = 35; }
    else if (dir === -1 && i <= 0) { pick(); wait = 6; }
    setTimeout(tick, dir === 1 ? 55 + Math.random() * 50 : 22);
  })();
})();

// ---------- Custom title bar buttons ----------
(function titlebar() {
  const win = tauri?.window?.getCurrentWindow?.();
  const min = document.getElementById("tb-min"), max = document.getElementById("tb-max"), close = document.getElementById("tb-close");
  if (!win || !min) return;
  min.onclick = () => win.minimize();
  max.onclick = () => win.toggleMaximize();
  close.onclick = () => win.close();
  const sync = () => win.isMaximized().then((m) => { max.classList.toggle("on", m); max.title = max.ariaLabel = m ? "Restore" : "Maximize"; }).catch(() => {});
  // Resizing (and maximize) fires a burst of resize events: pause animations and transitions while it
  // lasts and ask the window about its state once at the end, not on every event.
  let t = 0;
  window.addEventListener("resize", () => {
    document.documentElement.classList.add("resizing");
    clearTimeout(t);
    t = setTimeout(() => { document.documentElement.classList.remove("resizing"); sync(); }, 140);
  });
  sync();
})();


// Keep the window feeling like an app, not a web page: no developer tools, no page menu, no view-source, no reload.
// (Text fields keep their own copy/paste menu.) Release builds ship without the developer tools as well.
document.addEventListener("contextmenu", (e) => { if (!e.target.closest?.("input, textarea, [contenteditable]")) e.preventDefault(); });
document.addEventListener("keydown", (e) => {
  const k = e.key.toLowerCase(), ctrl = e.ctrlKey || e.metaKey;
  const devtools = k === "f12" || (ctrl && e.shiftKey && ["i", "j", "c"].includes(k));
  const page = (ctrl && ["u", "p", "s", "r"].includes(k) && !e.shiftKey) || k === "f5" || (ctrl && e.shiftKey && k === "r");
  if (devtools || page) e.preventDefault();
}, true);
