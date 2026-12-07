"use strict";
// Editing Assets: a library of videos, GIFs, images and sounds for edits.
// One manager UI, mounted on the Projects page and as a popup inside the editor.
// Uses app.js globals: el, invoke, fileSrc, toast, askConfirm.
(function () {
  const KINDS = [["all", "All"], ["video", "Videos"], ["gif", "GIFs"], ["image", "Images"], ["audio", "Sounds"]];
  const KIND_LABEL = { video: "Video", gif: "GIF", image: "Image", audio: "Sound" };
  const SORTS = [["new", "Newest"], ["name", "Name"], ["size", "Largest"]];
  const ACCEPT = ".mp4,.mov,.mkv,.webm,.m4v,.avi,.gif,.png,.jpg,.jpeg,.webp,.bmp,.mp3,.wav,.m4a,.aac,.ogg,.oga,.opus,.flac,.wma,.aif,.aiff";
  const CHUNK = 8 << 20;
  const MAX_TAGS = 20;
  const NS = "http://www.w3.org/2000/svg";
  const PATHS = {
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
    play: '<path d="M8 5.5v13l11-6.5z"/>',
    pause: '<path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z"/>',
    note: '<path d="M9 18V6l11-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="16" r="2.5"/>',
    image: '<rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="9" cy="10" r="1.8"/><path d="m4 18 5-5 4 4 3-3 4 4"/>',
    folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    tag: '<path d="M3 12V4h8l10 10-8 8z"/><circle cx="8" cy="9" r="1.3"/>',
    trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
    edit: '<path d="M4 20h4l11-11-4-4L4 16z"/>',
    x: '<path d="M6 6l12 12M18 6 6 18"/>',
    film: '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="M10 9.5v5l4-2.5z"/>',
  };
  const ico = (n, s = 16) => {
    const v = document.createElementNS(NS, "svg");
    v.setAttribute("viewBox", "0 0 24 24"); v.setAttribute("width", s); v.setAttribute("height", s);
    v.setAttribute("fill", "none"); v.setAttribute("stroke", "currentColor"); v.setAttribute("stroke-width", "1.8");
    v.setAttribute("stroke-linecap", "round"); v.setAttribute("stroke-linejoin", "round"); v.setAttribute("aria-hidden", "true");
    v.innerHTML = PATHS[n] || ""; // static icon paths only, never data
    return v;
  };
  const mb = (b) => (b >= 1 << 30 ? `${(b / (1 << 30)).toFixed(1)} GB` : b >= 1 << 20 ? `${(b / (1 << 20)).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
  const date = (s) => new Date(s * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  const stem = (n) => n.replace(/\.[^.]+$/, "");
  const extOf = (n) => (n.match(/\.[^.]+$/) || [""])[0];
  const btn = (label, cls, on, icon, title) => el("button", { class: `btn ${cls || ""}`, type: "button", title: title || null, onclick: on }, icon ? ico(icon, 15) : null, label ? el("span", { text: label }) : null);

  /// Sends one file to the library in pieces (it can be gigabytes) and files it under `category`.
  async function sendFile(f, category, label = "") {
    const name = encodeURIComponent(f.name);
    for (let off = 0; off < f.size || off === 0; off += CHUNK) {
      await invoke("assets_chunk", await f.slice(off, off + CHUNK).arrayBuffer(), { headers: { "x-name": name, "x-offset": String(off) } });
      toast(`${label}Adding ${f.name}… ${Math.min(100, Math.round(((off + CHUNK) / Math.max(1, f.size)) * 100))}%`);
      if (f.size === 0) break;
    }
    return invoke("assets_done", { name: f.name, category });
  }

  /// Mounts the manager in `host`. opts: { popup, onUse(asset, mode), onClose }.
  function mount(host, opts = {}) {
    const popup = !!opts.popup;
    const S = { info: null, categories: [], assets: [], q: "", kind: "all", cat: null, tags: new Set(), sort: "new", sel: new Set(), focus: null, loading: true, error: "", busy: 0 };
    let playing = null; // the audio element behind a card's play button
    let dead = false;

    const root = el("div", { class: `as ${popup ? "as-pop" : ""}`, "data-own-drop": "1" });
    const pathLine = el("div", { class: "as-path" });
    const search = el("input", { type: "text", placeholder: "Search by name, tag or category", "aria-label": "Search assets", spellcheck: "false", oninput: (e) => { S.q = e.target.value; draw(); } });
    const fileIn = el("input", { type: "file", multiple: true, accept: ACCEPT, hidden: true, onchange: (e) => { const f = [...e.target.files]; e.target.value = ""; upload(f); } });
    const kindSeg = el("div", { class: "seg", role: "group", "aria-label": "Type" });
    const sortSel = el("select", { class: "as-sel", "aria-label": "Sort", onchange: (e) => { S.sort = e.target.value; draw(); } }, SORTS.map(([v, t]) => el("option", { value: v, text: t })));
    const side = el("nav", { class: "as-side", "aria-label": "Categories and tags" });
    const gridWrap = el("div", { class: "as-main" });
    const bulk = el("div", { class: "as-bulk", hidden: true });
    const grid = el("div", { class: "as-grid", role: "listbox", "aria-label": "Assets", "aria-multiselectable": "true" });
    const empty = el("div", { class: "empty as-empty", hidden: true });
    const prev = el("aside", { class: "as-prev", "aria-label": "Preview" });
    const drop = el("div", { class: "as-drop", hidden: true }, el("div", { text: "Drop files to add them to the library" }));
    gridWrap.append(bulk, grid, empty);
    root.append(
      el("div", { class: "as-head" },
        el("div", { class: "as-ttl" },
          el("h1", { class: "pj-title", text: "Editing Assets" }),
          pathLine),
        el("div", { class: "btns" },
          btn("Open folder", "", () => invoke("assets_reveal", { path: null }).catch((x) => toast(String(x))), "folder"),
          btn("Change location…", "", changeLocation, null, "Choose where the Editing Assets folder lives"),
          popup ? btn("", "ghost as-x", () => opts.onClose?.(), "x", "Close (Esc)") : null)),
      el("div", { class: "as-bar" },
        el("label", { class: "search" }, ico("search"), search),
        kindSeg, sortSel,
        el("span", { class: "as-grow" }),
        btn("Add files…", "primary", () => fileIn.click(), "plus", "Videos, GIFs, images and sounds. You can also drop files here."), fileIn),
      el("div", { class: "as-body" }, side, gridWrap, prev),
      drop);
    host.replaceChildren(root);

    // ---------- data ----------
    async function load(keepFocus = true) {
      try {
        const st = await invoke("assets_state");
        S.info = st.info; S.categories = st.categories; S.assets = st.assets; S.error = "";
      } catch (x) { S.error = String(x); }
      S.loading = false;
      const have = new Set(S.assets.map((a) => a.path));
      S.sel = new Set([...S.sel].filter((p) => have.has(p)));
      if (!keepFocus || !have.has(S.focus)) S.focus = null;
      if (S.cat && S.cat !== "" && !S.categories.includes(S.cat)) S.cat = null;
      draw();
    }
    const byPath = (p) => S.assets.find((a) => a.path === p);
    const allTags = () => {
      const m = new Map();
      for (const a of S.assets) for (const t of a.tags) m.set(t, (m.get(t) || 0) + 1);
      return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    };
    function visible() {
      const q = S.q.trim().toLowerCase();
      let l = S.assets.filter((a) => {
        if (S.kind !== "all" && a.kind !== S.kind) return false;
        if (S.cat !== null && a.category !== S.cat) return false;
        for (const t of S.tags) if (!a.tags.includes(t)) return false;
        if (q && !`${a.name} ${a.category} ${a.tags.join(" ")}`.toLowerCase().includes(q)) return false;
        return true;
      });
      l = l.slice().sort(S.sort === "name" ? (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })
        : S.sort === "size" ? (a, b) => b.bytes - a.bytes : (a, b) => b.modified - a.modified);
      return l;
    }

    // ---------- actions ----------
    async function guard(fn) { try { return await fn(); } catch (x) { toast(String(x)); return undefined; } }
    async function changeLocation() {
      const picked = await invoke("pick_folder", { title: "Choose where Editing Assets lives" }).catch(() => null);
      if (!picked) return;
      stopAudio();
      const info = await guard(() => invoke("assets_set_folder", { parent: picked }));
      if (info) { toast("Editing Assets moved. Everything came along"); await load(); }
    }
    async function upload(files) {
      files = files.filter((f) => /\.(mp4|mov|mkv|webm|m4v|avi|gif|png|jpe?g|webp|bmp|mp3|wav|m4a|aac|og[ga]|opus|flac|wma|aiff?)$/i.test(f.name));
      if (!files.length) return toast("Those files aren't videos, GIFs, images or sounds");
      const category = typeof S.cat === "string" ? S.cat : "";
      S.busy++; let added = 0, last = null;
      for (const [i, f] of files.entries()) {
        const label = files.length > 1 ? `${i + 1}/${files.length} ` : "";
        try {
          last = await sendFile(f, category, label);
          added++;
        } catch (x) { invoke("assets_cancel", { name: f.name }).catch(() => {}); toast(`${f.name}: ${x}`); }
      }
      S.busy--;
      if (added) { toast(added === 1 ? `Added ${last.name}` : `Added ${added} files`); await load(); if (last) select(last.path, false); }
    }
    function remove(paths) {
      if (!paths.length) return;
      const one = paths.length === 1 ? byPath(paths[0])?.name : null;
      askConfirm(one ? `Delete ${one}?` : `Delete ${paths.length} assets?`, "They go to the Recycle Bin. Edits that already use them keep working until you reopen the project.", "Delete", async () => {
        stopAudio();
        const n = await guard(() => invoke("assets_delete", { paths }));
        if (n != null) { toast(n === 1 ? "Deleted. It is in the Recycle Bin" : `Deleted ${n}. They are in the Recycle Bin`); S.sel.clear(); await load(false); }
      });
    }
    async function moveTo(paths, category) {
      const n = await guard(() => invoke("assets_move", { paths, category }));
      if (n != null) { toast(category ? `Moved ${n} to ${category}` : `Moved ${n} out of its category`); await load(); }
    }
    async function setTags(a, tags) {
      const got = await guard(() => invoke("assets_tags", { path: a.path, tags }));
      if (got) { a.tags = got; draw(); prev.querySelector('input[aria-label="Add a tag"]')?.focus(); }
    }
    async function rename(a, to) {
      to = to.trim();
      if (!to || to === a.name) return draw();
      if (!extOf(to)) to += extOf(a.name);
      stopAudio();
      const r = await guard(() => invoke("assets_rename", { path: a.path, name: to }));
      if (r) { S.focus = r.path; S.sel = new Set([r.path]); toast(`Renamed to ${r.name}`); }
      await load();
    }
    function newCategory(then) {
      promptName("New category", "Group assets however you like: Memes, Sound effects, Intros…", "", "Create", async (name) => {
        const made = await guard(() => invoke("assets_category_make", { name }));
        if (made != null) { await load(); then?.(made); }
      });
    }
    function renameCategory(c) {
      promptName(`Rename ${c}`, "The files inside keep their tags.", c, "Rename", async (name) => {
        if (name === c) return;
        const made = await guard(() => invoke("assets_category_rename", { from: c, to: name }));
        if (made != null) { if (S.cat === c) S.cat = made; await load(); }
      });
    }
    function deleteCategory(c) {
      askConfirm(`Delete category ${c}?`, "Its files are not deleted. They move out to the main library and keep their tags.", "Delete category", async () => {
        const ok = await guard(async () => { await invoke("assets_category_delete", { name: c }); return true; });
        if (ok) { if (S.cat === c) S.cat = null; await load(); }
      });
    }

    // Small themed text prompt (the confirm box has no field).
    function promptName(title, text, value, okLabel, onOk) {
      const prevFocus = document.activeElement;
      const input = el("input", { type: "text", class: "as-in", value, maxlength: "40", "aria-label": title, spellcheck: "false" });
      const close = () => { wrap.remove(); document.removeEventListener("keydown", key, true); prevFocus?.focus?.(); };
      const go = () => { const v = input.value.trim(); if (!v) return input.focus(); close(); onOk(v); };
      const key = (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } else if (e.key === "Enter" && document.activeElement === input) { e.preventDefault(); e.stopPropagation(); go(); } };
      const wrap = el("div", { class: "modal confirm", role: "dialog", "aria-modal": "true", "aria-label": title, onclick: (e) => { if (e.target === wrap) close(); } },
        el("div", { class: "cbox" }, el("h2", { text: title }), el("p", { text }), input,
          el("div", { class: "cact" }, el("button", { class: "btn", type: "button", onclick: close }, el("span", { text: "Cancel" })),
            el("button", { class: "btn pri primary", type: "button", onclick: go }, el("span", { text: okLabel })))));
      document.addEventListener("keydown", key, true);
      document.body.append(wrap);
      input.focus(); input.select();
    }

    // ---------- audio / preview ----------
    function stopAudio() {
      if (playing) { playing.audio.pause(); playing.btn?.replaceChildren(ico("play", 18)); playing.btn?.classList.remove("on"); playing = null; }
    }
    function toggleCardAudio(a, b) {
      if (playing && playing.path === a.path) return stopAudio();
      stopAudio();
      const au = new Audio(fileSrc(a.path));
      au.volume = 0.8;
      playing = { audio: au, path: a.path, btn: b };
      b.replaceChildren(ico("pause", 18)); b.classList.add("on");
      au.onended = () => { if (playing?.audio === au) stopAudio(); };
      au.onerror = () => { stopAudio(); toast(`${a.name} can't be played. The file may be damaged`); };
      au.play().catch(() => {});
    }
    function thumb(a) {
      const box = el("div", { class: `as-thumb k-${a.kind}` });
      if (a.kind === "image" || a.kind === "gif") {
        const im = el("img", { src: fileSrc(a.path), alt: "", loading: "lazy", draggable: "false" });
        im.onerror = () => { im.remove(); box.append(ico("image", 28)); };
        box.append(im);
      } else if (a.kind === "video") {
        const v = el("video", { src: `${fileSrc(a.path)}#t=0.1`, muted: true, preload: "metadata", playsinline: true, tabindex: "-1" });
        v.muted = true;
        v.onerror = () => { v.remove(); box.append(ico("film", 28)); };
        box.append(v);
        box.addEventListener("mouseenter", () => v.play().catch(() => {}));
        box.addEventListener("mouseleave", () => { v.pause(); v.currentTime = 0.1; });
      } else {
        const b = el("button", { class: "as-play", type: "button", "aria-label": `Play ${a.name}`, onclick: (e) => { e.stopPropagation(); toggleCardAudio(a, b); } }, ico("play", 18));
        if (playing?.path === a.path) { b.replaceChildren(ico("pause", 18)); b.classList.add("on"); playing.btn = b; }
        box.append(ico("note", 26), b);
      }
      return box;
    }

    // ---------- selection ----------
    let anchor = null;
    function select(path, multi, range) {
      const list = visible().map((a) => a.path);
      if (range && anchor && list.includes(anchor)) {
        const [i, j] = [list.indexOf(anchor), list.indexOf(path)].sort((x, y) => x - y);
        S.sel = new Set(list.slice(i, j + 1));
      } else if (multi) {
        if (!S.sel.delete(path)) S.sel.add(path);
        anchor = path;
      } else { S.sel = new Set([path]); anchor = path; }
      S.focus = S.sel.has(path) ? path : [...S.sel].pop() || null;
      draw();
    }

    // ---------- drawing ----------
    function drawSide() {
      const counts = new Map(); let loose = 0;
      for (const a of S.assets) { if (a.category) counts.set(a.category, (counts.get(a.category) || 0) + 1); else loose++; }
      const row = (label, val, n, cat) => {
        const on = S.cat === val;
        const b = el("button", { class: `as-cat ${on ? "on" : ""}`, type: "button", "aria-pressed": String(on), onclick: () => { S.cat = on && val !== null ? null : val; draw(); } },
          ico(cat ? "folder" : "film", 15), el("span", { class: "as-cat-n", text: label }), el("span", { class: "as-cnt", text: String(n) }));
        // Dropping assets on a category moves them there.
        b.addEventListener("dragover", (e) => { if ([...e.dataTransfer.types].includes("application/x-archy-asset")) { e.preventDefault(); b.classList.add("drop"); } });
        b.addEventListener("dragleave", () => b.classList.remove("drop"));
        b.addEventListener("drop", (e) => {
          b.classList.remove("drop");
          const raw = e.dataTransfer.getData("application/x-archy-asset"); if (!raw) return;
          e.preventDefault(); e.stopPropagation();
          let paths; try { paths = JSON.parse(raw); } catch { return; }
          if (val === null) return;
          moveTo(paths, val);
        });
        if (!cat) return b;
        return el("div", { class: "as-catrow" }, b,
          el("button", { class: "as-mini", type: "button", title: `Rename ${label}`, "aria-label": `Rename ${label}`, onclick: () => renameCategory(label) }, ico("edit", 13)),
          el("button", { class: "as-mini", type: "button", title: `Delete ${label}`, "aria-label": `Delete category ${label}`, onclick: () => deleteCategory(label) }, ico("trash", 13)));
      };
      const tags = allTags();
      side.replaceChildren(...[
        el("div", { class: "as-sec", text: "Library" }),
        row("All assets", null, S.assets.length, false),
        row("Uncategorized", "", loose, false),
        el("div", { class: "as-sec" }, el("span", { text: "Categories" }), el("button", { class: "as-mini", type: "button", title: "New category", "aria-label": "New category", onclick: () => newCategory() }, ico("plus", 14))),
        ...S.categories.map((c) => row(c, c, counts.get(c) || 0, true)),
        S.categories.length ? null : el("div", { class: "as-hint", text: "Make categories like Memes or Sound effects to keep things tidy." }),
        el("div", { class: "as-sec", text: "Tags" }),
        el("div", { class: "as-tags" },
          ...(tags.length ? tags.map(([t, n]) => el("button", { class: `chip ${S.tags.has(t) ? "chip-on" : ""}`, type: "button", "aria-pressed": String(S.tags.has(t)), title: "Show only assets with this tag", onclick: () => { if (!S.tags.delete(t)) S.tags.add(t); draw(); } }, `${t} `, el("span", { class: "as-cnt", text: String(n) })))
            : [el("div", { class: "as-hint", text: "Tag an asset to find it fast. Tags show up here." })])),
        S.tags.size ? btn("Clear tag filter", "ghost", () => { S.tags.clear(); draw(); }) : null].filter(Boolean));
    }

    function drawBulk() {
      const n = S.sel.size;
      bulk.hidden = n < 2;
      if (n < 2) return;
      const paths = [...S.sel];
      const to = el("select", { class: "as-sel", "aria-label": "Move selected to a category", onchange: (e) => { const v = e.target.value; e.target.value = "\u0000"; if (v !== "\u0000") moveTo(paths, v); } },
        el("option", { value: "\u0000", text: "Move to…" }), el("option", { value: "", text: "Uncategorized" }), ...S.categories.map((c) => el("option", { value: c, text: c })));
      bulk.replaceChildren(el("strong", { text: `${n} selected` }), to, btn("Delete", "", () => remove(paths), "trash"), btn("Clear", "ghost", () => { S.sel.clear(); S.focus = null; draw(); }));
    }

    function drawGrid() {
      const list = visible();
      grid.replaceChildren(...list.map((a) => {
        const on = S.sel.has(a.path);
        const card = el("div", { class: `as-card ${on ? "sel" : ""} ${S.focus === a.path ? "foc" : ""}`, role: "option", "aria-selected": String(on), tabindex: "0", draggable: "true", "data-path": a.path, title: a.name,
          onclick: (e) => select(a.path, e.ctrlKey || e.metaKey, e.shiftKey),
          ondblclick: () => { if (popup) use(a, a.kind === "video" ? "trim" : "add"); },
          onkeydown: (e) => { if (e.key === "Enter") { e.preventDefault(); if (popup) use(a, a.kind === "video" ? "trim" : "add"); else select(a.path, false); } else if (e.key === " ") { e.preventDefault(); select(a.path, e.ctrlKey || e.metaKey, e.shiftKey); } },
          ondragstart: (e) => {
            if (!S.sel.has(a.path)) { S.sel = new Set([a.path]); S.focus = a.path; }
            e.dataTransfer.setData("application/x-archy-asset", JSON.stringify([...S.sel]));
            e.dataTransfer.effectAllowed = "move";
          } },
          thumb(a),
          el("div", { class: "as-cap" },
            el("div", { class: "as-nm", text: a.name }),
            el("div", { class: "as-sub", text: `${KIND_LABEL[a.kind] || a.kind} · ${mb(a.bytes)}` })),
          a.tags.length ? el("div", { class: "as-ctags" }, a.tags.slice(0, 3).map((t) => el("span", { class: "as-ctag", text: t }))) : null);
        return card;
      }));
      const total = S.assets.length;
      empty.hidden = list.length > 0 || S.loading;
      grid.hidden = !list.length;
      if (!empty.hidden) {
        empty.replaceChildren(ico(S.error ? "x" : "film", 30));
        if (S.error) {
          empty.append(el("div", { class: "t1", text: "Couldn't open Editing Assets" }), el("div", { class: "sub", text: S.error }), btn("Try again", "", () => load()));
        } else if (!total) {
          empty.append(el("div", { class: "t1", text: "Nothing here yet" }), el("div", { class: "sub", text: "Add memes, GIFs, images and sounds you reuse in edits. Drag files in or press Add files." }), btn("Add files…", "primary", () => fileIn.click(), "plus"));
        } else {
          empty.append(el("div", { class: "t1", text: "No assets match" }), el("div", { class: "sub", text: "Try a different word, or clear the filters." }),
            btn("Clear filters", "", () => { S.q = ""; search.value = ""; S.kind = "all"; S.cat = null; S.tags.clear(); draw(); }));
        }
      }
      if (S.loading) { empty.hidden = false; empty.replaceChildren(el("div", { class: "sub", text: "Loading…" })); }
    }

    async function use(a, mode) { stopAudio(); await opts.onUse?.(a, mode); }

    function drawPrev() {
      const a = S.focus ? byPath(S.focus) : null;
      if (S.sel.size > 1) {
        prev.replaceChildren(el("div", { class: "as-ph" }, ico("film", 28), el("div", { class: "t2", text: `${S.sel.size} assets selected` }), el("div", { class: "sub", text: "Move them to a category or delete them with the bar above the grid. Drag them onto a category on the left." })));
        return;
      }
      if (!a) {
        prev.replaceChildren(el("div", { class: "as-ph" }, ico("film", 28), el("div", { class: "t2", text: "Pick an asset" }), el("div", { class: "sub", text: "It plays here. You can rename it, tag it and file it in a category." })));
        return;
      }
      let view;
      const fail = () => el("div", { class: "as-ph" }, ico("x", 24), el("div", { class: "sub", text: "This file can't be previewed. It may be damaged or use a format Windows can't play." }));
      const src = fileSrc(a.path);
      if (a.kind === "image" || a.kind === "gif") {
        view = el("img", { class: "as-big", src, alt: a.name });
        view.onerror = () => view.replaceWith(fail());
      } else if (a.kind === "video") {
        view = el("video", { class: "as-big", src, controls: true, preload: "metadata", playsinline: true });
        view.onerror = () => view.replaceWith(fail());
      } else {
        const au = el("audio", { src, controls: true, preload: "metadata" });
        au.onerror = () => wrap.replaceWith(fail());
        const wrap = el("div", { class: "as-aud" }, ico("note", 34), au);
        view = wrap;
      }
      const cur = a.tags.slice();
      const dl = el("datalist", { id: `as-dl-${popup ? "p" : "m"}` }, allTags().filter(([t]) => !cur.includes(t)).map(([t]) => el("option", { value: t })));
      const tagIn = el("input", { type: "text", class: "as-in", list: dl.id, placeholder: cur.length >= MAX_TAGS ? "Tag limit reached" : "Add a tag, press Enter", maxlength: "30", disabled: cur.length >= MAX_TAGS, "aria-label": "Add a tag", spellcheck: "false",
        onkeydown: (e) => {
          e.stopPropagation();
          if (e.key === "Enter" || e.key === ",") {
            e.preventDefault();
            const t = tagIn.value.replace(/,/g, "").trim().toLowerCase();
            if (t && !cur.includes(t)) setTags(a, [...cur, t]); else tagIn.value = "";
          } else if (e.key === "Backspace" && !tagIn.value && cur.length) setTags(a, cur.slice(0, -1));
        } });
      const nameIn = el("input", { type: "text", class: "as-in as-name", value: a.name, "aria-label": "File name", spellcheck: "false", maxlength: "120",
        onkeydown: (e) => { e.stopPropagation(); if (e.key === "Enter") { e.preventDefault(); nameIn.blur(); } else if (e.key === "Escape") { nameIn.value = a.name; nameIn.blur(); } },
        onblur: () => { if (nameIn.value.trim() !== a.name) rename(a, nameIn.value); } });
      const catSel = el("select", { class: "as-sel as-in", "aria-label": "Category", onchange: (e) => moveTo([a.path], e.target.value) },
        el("option", { value: "", text: "Uncategorized" }), ...S.categories.map((c) => el("option", { value: c, text: c })));
      catSel.value = a.category;
      prev.replaceChildren(
        el("div", { class: "as-view" }, view),
        el("div", { class: "as-form" },
          el("label", { class: "as-lbl", text: "Name" }), nameIn,
          el("label", { class: "as-lbl", text: "Category" }), catSel,
          el("label", { class: "as-lbl", text: "Tags" }),
          el("div", { class: "as-tagbox" },
            ...cur.map((t) => el("span", { class: "as-tagchip" }, t, el("button", { type: "button", title: `Remove ${t}`, "aria-label": `Remove tag ${t}`, onclick: () => setTags(a, cur.filter((x) => x !== t)) }, ico("x", 11)))),
            tagIn, dl),
          el("div", { class: "as-meta", text: `${KIND_LABEL[a.kind] || a.kind} · ${mb(a.bytes)} · ${date(a.modified)}` })),
        el("div", { class: "as-acts" },
          popup ? btn(a.kind === "video" ? "Add to timeline" : a.kind === "audio" ? "Add sound to timeline" : "Add to timeline", "primary", () => use(a, a.kind === "video" ? "trim" : "add"), "plus") : null,
          popup && a.kind === "video" ? btn("Add to editor bay", "", () => use(a, "bay"), null, "Put the whole video in the media bay without trimming") : null,
          btn("Rename", "", () => { nameIn.focus(); nameIn.setSelectionRange(0, stem(a.name).length); }, "edit"),
          btn("Show in folder", "", () => invoke("assets_reveal", { path: a.path }).catch((x) => toast(String(x))), "folder"),
          btn("Delete", "", () => remove([a.path]), "trash")));
    }

    function draw() {
      if (dead) return;
      pathLine.textContent = S.info ? `${S.info.path}${S.info.custom ? "" : "  ·  next to your clips"}` : "";
      pathLine.title = S.info?.path || "";
      kindSeg.replaceChildren(...KINDS.map(([v, t]) => el("button", { type: "button", class: S.kind === v ? "on" : "", "aria-pressed": String(S.kind === v), onclick: () => { S.kind = v; draw(); } }, t)));
      sortSel.value = S.sort;
      drawSide(); drawBulk(); drawGrid(); drawPrev();
    }

    // ---------- keyboard ----------
    root.addEventListener("keydown", (e) => {
      if (popup) e.stopPropagation(); // the editor's shortcuts must not fire behind the popup
      const t = e.target;
      if (t.matches?.("input, select, textarea")) return;
      if (e.key === "Delete" && S.sel.size) { e.preventDefault(); remove([...S.sel]); }
      else if (e.key === "F2" && S.focus) { e.preventDefault(); prev.querySelector(".as-name")?.focus(); }
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") { e.preventDefault(); S.sel = new Set(visible().map((a) => a.path)); draw(); }
      else if (e.key === "Escape" && popup) { e.preventDefault(); opts.onClose?.(); }
      else if (e.key === " " && S.focus && !t.closest?.(".as-card")) {
        const m = prev.querySelector("video, audio");
        if (m) { e.preventDefault(); m.paused ? m.play().catch(() => {}) : m.pause(); }
      } else if (/^Arrow/.test(e.key) && t.closest?.(".as-card")) {
        const cards = [...grid.children]; const i = cards.indexOf(t.closest(".as-card"));
        const cols = Math.max(1, Math.floor(grid.clientWidth / (cards[0]?.offsetWidth || 1)));
        const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -cols, ArrowDown: cols }[e.key];
        const nx = cards[Math.min(cards.length - 1, Math.max(0, i + step))];
        if (nx) { e.preventDefault(); nx.focus(); select(nx.dataset.path, false, e.shiftKey); grid.querySelector(`[data-path="${CSS.escape(nx.dataset.path)}"]`)?.focus(); }
      }
    });

    // ---------- drop files in ----------
    let depth = 0;
    const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
    root.addEventListener("dragenter", (e) => { if (!hasFiles(e)) return; e.preventDefault(); e.stopPropagation(); depth++; drop.hidden = false; });
    root.addEventListener("dragleave", (e) => { if (!hasFiles(e)) return; depth = Math.max(0, depth - 1); if (!depth) drop.hidden = true; });
    root.addEventListener("dragover", (e) => { if (hasFiles(e)) { e.preventDefault(); e.stopPropagation(); } });
    root.addEventListener("drop", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault(); e.stopPropagation(); depth = 0; drop.hidden = true;
      upload([...e.dataTransfer.files]);
    });

    draw();
    load();
    return {
      reload: () => load(),
      destroy: () => { dead = true; stopAudio(); root.remove(); },
      stop: stopAudio,
      root,
    };
  }

  /// The popup used by the editor's Add media section.
  function openPopup(opts = {}) {
    const prevFocus = document.activeElement;
    const host = el("div", { class: "as-host" });
    const wrap = el("div", { class: "modal as-modal", role: "dialog", "aria-modal": "true", "aria-label": "Editing Assets", onclick: (e) => { if (e.target === wrap) close(); } }, host);
    let ctl;
    const close = () => { ctl?.destroy(); wrap.remove(); prevFocus?.focus?.(); opts.onClosed?.(); };
    ctl = mount(host, { popup: true, onClose: close, onUse: async (a, mode) => { close(); await opts.onUse?.(a, mode); } });
    (document.querySelector("#editor") || document.body).append(wrap);
    wrap.querySelector(".as-in, input")?.focus?.();
    return { close };
  }

  window.Assets = { mount, openPopup, sendFile };
})();
