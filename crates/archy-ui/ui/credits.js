"use strict";
// About Archy page: what it is, who helped, and what it is built on. The logo and the About button open it.
// To thank someone, add them to PEOPLE below under a tier; the same names go in README.md under "Credits".
// Profile links must also be listed in OPENABLE in crates/archy-ui/src/main.rs (the app only opens listed pages).
(() => {
  const TIERS = [
    { id: "top", title: "#1 Top tester", blurb: "Tested more than anyone and kept Archy honest." },
    { id: "active", title: "Highest active testers", blurb: "Tested every build and reported back, again and again." },
    { id: "standard", title: "Contributors", blurb: "Tried Archy early and told us what broke." },
  ];
  const SITES = {
    instagram: { label: "Instagram", url: (h) => `https://www.instagram.com/${h}`, shown: (h) => `@${h}` },
    tiktok: { label: "TikTok", url: (h) => `https://www.tiktok.com/@${h}`, shown: (h) => h },
  };
  const PEOPLE = [
    { tier: "top", name: "ENVIETY", color: "#FFC933", gold: true, sprite: ["#..#..#", "#######", "##o#o##", "#######", ".#####.", "..#.#..", ".#...#."], links: [["tiktok", "enviety6"], ["instagram", "zxy.nehan"]] },
    { tier: "active", rank: 1, name: "KD", color: "#FF4D4D", sprite: ["#.#.#.#", ".#####.", "..#o#..", ".#####.", "..###..", "..#.#..", ".#...#."], links: [["instagram", "kd7_baller"]] },
    { tier: "active", rank: 2, name: "Prinyout", color: "#FFE14D", sprite: ["...#...", "..###..", ".#o.o#.", "#######", ".#.#.#.", "..###..", ".#...#."], links: [["instagram", "tamseel.ducky"]] },
    { tier: "standard", name: "DmxDoll", color: "#FF8A3D", sprite: ["#.....#", ".#...#.", "#######", "##o#o##", "#######", ".#.#.#.", "#.....#"], links: [["instagram", "dmx_shiv"]] },
    { tier: "standard", name: "Ash", color: "#A56BFF", sprite: ["..###..", ".#####.", "#o###o#", "#######", "#.###.#", "..#.#..", ".##.##."], links: [["instagram", "zxy.shem"]] },
  ];
  const BUILT_ON = [
    ["FFmpeg", "clip editing and export (GPL-3.0 build by Gyan Doshi), run as a separate program", "https://ffmpeg.org/"],
    ["sherpa-onnx", "on-device voice clipping, with its gigaspeech keyword-spotting model (Apache-2.0)", "https://github.com/k2-fsa/sherpa-onnx"],
    ["ONNX Runtime", "runs the voice models (MIT)", "https://onnxruntime.ai/"],
    ["Tauri", "the window you are looking at", "https://tauri.app/"],
    ["Google Fonts", "Montserrat, Anton, Bebas Neue, Bangers, Lilita One, Luckiest Guy, Titan One, Bungee, Press Start 2P, VT323, Orbitron, Audiowide, Russo One, Black Ops One, Permanent Marker: the caption fonts, by their own makers (SIL Open Font License; Luckiest Guy and Permanent Marker are Apache-2.0)", "https://fonts.google.com/"],
  ];

  const SVG = "http://www.w3.org/2000/svg";
  const svg = (tag, attrs, ...kids) => {
    const n = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    kids.forEach((k) => n.appendChild(k));
    return n;
  };
  // Brand marks (Instagram outline, TikTok note), drawn in currentColor.
  const ICONS = {
    instagram: () => svg("svg", { viewBox: "0 0 24 24", class: "ico", "aria-hidden": "true", fill: "none", stroke: "currentColor", "stroke-width": "2" },
      svg("rect", { x: "3", y: "3", width: "18", height: "18", rx: "5" }),
      svg("circle", { cx: "12", cy: "12", r: "4" }),
      svg("circle", { cx: "17.3", cy: "6.7", r: "1", fill: "currentColor", stroke: "none" })),
    tiktok: () => svg("svg", { viewBox: "0 0 24 24", class: "ico", "aria-hidden": "true", fill: "currentColor" },
      svg("path", { d: "M12.525.02c1.31-.02 2.61-.01 3.91-.02.08 1.53.63 3.09 1.75 4.17 1.12 1.11 2.7 1.62 4.24 1.79v4.03c-1.44-.05-2.89-.35-4.2-.97-.57-.26-1.1-.59-1.62-.93-.01 2.92.01 5.84-.02 8.75-.08 1.4-.54 2.79-1.35 3.94-1.31 1.92-3.58 3.17-5.91 3.21-1.43.08-2.86-.31-4.08-1.03-2.02-1.19-3.44-3.37-3.65-5.71-.02-.5-.03-1-.01-1.49.18-1.9 1.12-3.72 2.58-4.96 1.66-1.44 3.98-2.13 6.15-1.72.02 1.48-.04 2.96-.04 4.44-.99-.32-2.15-.23-3.02.37-.63.41-1.11 1.04-1.36 1.75-.21.51-.15 1.07-.14 1.61.24 1.64 1.82 3.02 3.5 2.87 1.12-.01 2.19-.66 2.77-1.61.19-.33.4-.67.41-1.06.1-1.79.06-3.57.07-5.36.01-4.03-.01-8.05.02-12.07z" })),
  };

  // Opened by the app (allow-listed in main.rs), since a plain target=_blank link goes nowhere inside the window.
  const open = (href) => window.__TAURI__?.core.invoke("open_release_page", { url: href }).catch((err) => toast(String(err)));
  const link = (text, href) => el("a", { href, text, onclick: (e) => { e.preventDefault(); open(href); } });

  const profile = ([site, handle]) => {
    const s = SITES[site];
    const href = s.url(handle);
    const a = el("a", { class: `who-link who-${site}`, href, title: `${s.label}: ${s.shown(handle)}`, onclick: (e) => { e.preventDefault(); open(href); } });
    a.append(ICONS[site](), el("span", { text: s.shown(handle) }));
    return a;
  };

  // Every avatar is a 7x7 pixel badge: a game-style sprite (# = colour, o = white highlight) in a colour taken from the name.
  // Sprites go out in PEOPLE order, so nobody shares one until there are more people than sprites.
  const SPRITES = [
    ["..###..", ".#####.", "#o###o#", "#######", "#######", "#######", "#.#.#.#"], // ghost
    ["...#...", ".#.#.#.", "..###..", "###o###", "..###..", ".#.#.#.", "...#..."], // crosshair
    ["....##.", "...##..", "..##...", ".#####.", "...##..", "..##...", ".##...."], // bolt
    ["#######", "#o#####", "#######", "#######", ".#####.", "..###..", "...#..."], // shield
    [".......", "#..#..#", "##.#.##", "#######", "#ooooo#", "#######", "......."], // crown
    [".#####.", "#o#####", "#######", ".#####.", "..###..", "...#...", "......."], // gem
    [".##.##.", "#o#####", "#######", "#######", ".#####.", "..###..", "...#..."], // heart
    [".#####.", "#######", "##.#.##", "#######", ".#.#.#.", ".#####.", "......."], // skull
  ];
  const HUES = ["#4D8DFF", "#4DD2FF", "#3EE0B0", "#FFB547", "#FF7A59", "#FF6FA8"];
  const hash = (str) => { let h = 2166136261; for (const ch of str) h = Math.imul(h ^ ch.codePointAt(0), 16777619); return h >>> 0; };
  const avatar = (p) => {
    const color = p.color || HUES[hash(p.name.toLowerCase()) % HUES.length];
    const sprite = p.sprite || SPRITES[PEOPLE.indexOf(p) % SPRITES.length];
    const cells = [];
    sprite.forEach((row, y) => [...row].forEach((c, x) => {
      if (c !== ".") cells.push(svg("rect", { x, y, width: 1, height: 1, fill: c === "o" ? "#fff" : color, "fill-opacity": c === "o" ? 0.92 : 1 }));
    }));
    const art = svg("svg", { viewBox: "0 0 7 7", class: "who-pix", "aria-hidden": "true", "shape-rendering": "crispEdges" }, ...cells);
    const av = el("span", { class: `who-av${p.gold ? " who-gold" : ""}` }, art);
    if (p.gold) av.append(el("i", { class: "sheen" }), el("i", { class: "spark s1" }), el("i", { class: "spark s2" }), el("i", { class: "spark s3" }));
    av.style.setProperty("--av", color);
    if (p.rank || p.tier === "top") av.append(el("em", { class: "who-rank", text: `#${p.rank || 1}` }));
    return av;
  };

  const person = (p) => el("li", { class: `who who-${p.tier}${p.gold ? " who-goldplate" : ""}` },
    ...(p.gold ? [el("i", { class: "plate-sheen" })] : []),
    avatar(p),
    el("div", { class: "who-body" },
      el("b", { class: "who-name", text: p.name.toUpperCase() }),
      el("div", { class: "who-links" }, ...p.links.map(profile))));

  const tier = (t) => {
    const list = PEOPLE.filter((p) => p.tier === t.id);
    return list.length ? el("section", { class: `about-tier tier-${t.id}` },
      el("div", { class: "tier-head" }, el("h3", { text: t.title }), el("span", { class: "tier-n", text: String(list.length) })),
      el("p", { class: "tier-blurb", text: t.blurb }),
      el("ul", { class: "who-list" }, ...list.map(person))) : "";
  };

  function render() {
    const box = document.getElementById("about");
    if (!box) return;
    const ver = document.getElementById("app-version")?.textContent || "";
    box.replaceChildren(
      el("header", { class: "about-hero" },
        el("img", { src: "logo.svg", alt: "", draggable: "false" }),
        el("div", {},
          el("h2", { id: "about-h", text: "Archy" }),
          el("span", { class: "about-ver", text: ver }),
          el("p", { class: "sub", text: "A free, open-source game clipper for Windows. Everything runs and stays on this PC: no account, no uploads. Released under the Apache License 2.0." }))),
      el("h3", { class: "about-sec", text: "Tested by" }),
      ...TIERS.map(tier),
      el("div", { class: "about-cols" },
        el("section", { class: "about-box" }, el("h3", { text: "Built on" }),
          el("ul", { class: "about-list" }, ...BUILT_ON.map(([n, what, href]) => el("li", {}, link(n, href), el("span", { text: what }))))),
        el("section", { class: "about-box" }, el("h3", { text: "Project" }),
          el("ul", { class: "about-list" },
            el("li", {}, link("Source, releases and issues", "https://github.com/hasthij/Archy"), el("span", { text: "report a bug or follow development" })),
            el("li", {}, link("Send feedback or report a bug", "https://github.com/hasthij/Archy/issues/new"), el("span", { text: "opens GitHub in your browser; needs a free GitHub account" })),
            el("li", {}, link("Rate Archy: star it on GitHub", "https://github.com/hasthij/Archy"), el("span", { text: "a star helps other players find it" })),
            el("li", {}, el("b", { text: "Log file" }), el("code", { text: "%APPDATA%\\Archy\\archy.log" }))))));
  }

  /// The logo opens the About page.
  document.getElementById("logo-about")?.addEventListener("click", () => show("about"));
  render();
  new MutationObserver(render).observe(document.getElementById("app-version") || document.body, { childList: true, characterData: true, subtree: true });
})();
