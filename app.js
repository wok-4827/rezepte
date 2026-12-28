"use strict";
// iPhone-Ansicht: Filter → Trefferliste → Rezept. Alle Rezepte werden einmal geladen,
// gefiltert wird hier. Im Heimnetz liefert der Mac die Rezepte. Als eigenständige Seite
// (data-source="datei") kommen sie aus einer ausgewählten Datei und werden samt Bildern im
// Browser gespeichert (Cache Storage), die Seite selbst hält sw.js bereit; nichts davon
// verlässt das Gerät. Inhalte kommen nur über textContent in die Seite, nie als HTML.

// ── Logik (ohne Seite, auch einzeln testbar) ────────────────────────────

const number = (v, digits) => v.toFixed(digits).replace(".", ",");
const euro = v => number(v, 2) + " €";
const trimmed = v => String(Math.round(v * 100) / 100).replace(".", ",");
const tagList = r => (r.tags || "").split(",").map(t => t.trim()).filter(t => t && t !== "cookidoo");
const ownAverage = r => r.ratings.length
  ? r.ratings.reduce((sum, [, v]) => sum + v, 0) / r.ratings.length : null;

function parseRating(text) {
  const value = parseFloat(text.replace(",", "."));
  return Number.isFinite(value) ? value : null;
}

function filterRecipes(recipes, filter) {
  const has = (text, q) => (text || "").toLowerCase().includes(q);
  const title = filter.title.trim().toLowerCase();
  const wanted = filter.ingredients.split(";").map(s => s.trim().toLowerCase()).filter(Boolean);
  const min = parseRating(filter.rating);
  return recipes.filter(r =>
    (!title || has(r.title, title) || has(r.title_de, title))
    && wanted.every(q => r.ingredients.some(([raw, de]) => has(raw, q) || has(de, q)))
    && filter.tags.every(t => tagList(r).includes(t))
    && (min === null || (ownAverage(r) !== null && ownAverage(r) >= min))
  ).sort((a, b) => (ownAverage(b) || 0) - (ownAverage(a) || 0) || (b.rating || 0) - (a.rating || 0));
}

const imageUrl = r => r.image ? `bild/${encodeURIComponent(r.source)}.jpg?v=${r.image}` : null;

function quantity([, , amount, range, unit]) {
  const value = range || (amount === null ? "" : trimmed(amount));
  return [value, unit].filter(Boolean).join(" ");
}

// Ältere Importe enthalten <nobr>/<strong> statt **; alles andere an Tags entfällt.
function parseSteps(text) {
  const plain = (text || "").replace(/<(nobr|strong)>\s*<(nobr|strong)>/gi, "**")
    .replace(/<\/(nobr|strong)>\s*<\/(nobr|strong)>/gi, "**")
    .replace(/<\/?(nobr|strong)>/gi, "**").replace(/<br\s*\/?>/gi, " ").replace(/<\/?[a-z][^>]*>/gi, "");
  return plain.split("\n").map(l => l.trim()).filter(Boolean).map(line => {
    const section = line.match(/^──+\s*(.*?)\s*──+$/);
    if (section) return { section: section[1] };
    const step = line.match(/^(\d+)\.\s+(.*)$/);
    const parts = (step ? step[2] : line).split("**");
    return {
      num: step ? step[1] + "." : "•",
      parts: parts.map((t, i) => ({ text: t, bold: i % 2 === 1 && i < parts.length - 1 })).filter(p => p.text),
    };
  });
}

// Rezeptdatei: "REZEPTE1", Länge des JSON-Teils (uint32, little endian), JSON, Bilder.
// Prüft alles, bevor etwas gespeichert wird. Ergebnis: { data, images: [[adresse, blob]] }
async function readRecipeFile(file) {
  const wrong = () => new Error("Das ist keine Rezeptdatei.");
  const head = await file.slice(0, 12).arrayBuffer();
  if (head.byteLength < 12 || new TextDecoder().decode(head.slice(0, 8)) !== "REZEPTE1") throw wrong();
  let position = 12 + new DataView(head).getUint32(8, true);
  let content;
  try { content = JSON.parse(await file.slice(12, position).text()); }
  catch { throw new Error("Die Rezeptdatei ist unvollständig."); }
  const { images, ...data } = content;
  if (!Array.isArray(data.recipes) || !Array.isArray(images)) throw wrong();
  const blobs = images.map(([source, image, size]) => {
    const blob = file.slice(position, position + size, "image/jpeg");
    position += size;
    return [imageUrl({ source, image }), blob];
  });
  if (position !== file.size) throw new Error("Die Rezeptdatei ist unvollständig.");
  return { data, images: blobs };
}

// ── Seite ───────────────────────────────────────────────────────────────

function startApp() {
  const $ = id => document.getElementById(id);
  const main = $("main");
  const empty = { title: "", ingredients: "", tags: [], rating: "" };
  const fromFile = document.body.dataset.source === "datei";
  let images = null;       // gespeicherte Bilder: {done, total}
  let pageStored = false;                                 // sw.js ist aktiv
  let data = null, loadedAt = 0, german = false, view = null;
  let filter = { ...empty };
  try { filter = { ...empty, ...JSON.parse(sessionStorage.getItem("filter")) }; } catch { /* leer */ }
  const scroll = {};
  const trail = [];   // besuchte Ansichten, um "eine zurück" von "neu geöffnet" zu unterscheiden

  function el(tag, props = {}, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children.filter(c => c !== null && c !== undefined && c !== ""));
    return node;
  }
  const saveFilter = () => sessionStorage.setItem("filter", JSON.stringify(filter));

  function filterView() {
    const reset = el("button", { type: "button", className: "reset", textContent: "Filter zurücksetzen" });
    const changed = () => {
      saveFilter();
      reset.hidden = !(filter.title || filter.ingredients || filter.rating || filter.tags.length);
    };
    reset.onclick = () => { filter = { ...empty, tags: [] }; saveFilter(); render(); };
    const input = (key, label, placeholder, mode) => {
      const field = el("input", { type: "text", value: filter[key], placeholder, autocomplete: "off",
                                  enterKeyHint: "search", spellcheck: false });
      if (mode) field.inputMode = mode;
      field.setAttribute("aria-label", label);
      field.setAttribute("autocorrect", "off");
      field.oninput = () => { filter[key] = field.value; changed(); };
      field.onkeydown = e => { if (e.key === "Enter") { field.blur(); location.hash = "liste"; } };
      return field;
    };
    const toggle = (className, text, isOn, action) => {
      const b = el("button", { type: "button", className, textContent: text });
      b.update = () => b.setAttribute("aria-pressed", isOn());
      b.onclick = () => { action(); changed(); };
      b.update();
      return b;
    };

    const tags = [...new Set(data.recipes.flatMap(tagList))].sort((a, b) => a.localeCompare(b, "de"));
    filter.tags = filter.tags.filter(t => tags.includes(t));
    const lists = el("div", { className: "card" }, ...tags.map(t => {
      const b = toggle("check", t, () => filter.tags.includes(t), () => {
        filter.tags = filter.tags.includes(t) ? filter.tags.filter(x => x !== t) : [...filter.tags, t];
        b.update();
      });
      return b;
    }));

    const rating = input("rating", "Eigene Mindestbewertung", "z. B. 3,5", "decimal");
    const chips = ["3", "3,5", "4", "4,5"].map(v => toggle("chip", v,
      () => parseRating(filter.rating) === parseRating(v),
      () => { filter.rating = rating.value = v; chips.forEach(c => c.update()); }));
    rating.addEventListener("input", () => chips.forEach(c => c.update()));

    const show = el("button", { type: "button", className: "primary", textContent: "Rezepte anzeigen" });
    show.onclick = () => { location.hash = "liste"; };
    changed();
    return [
      el("h2", { textContent: "Titel" }), input("title", "Titel", "z. B. Risotto"),
      el("h2", { textContent: "Zutaten" }), input("ingredients", "Zutaten", "z. B. Parmesan; Sahne"),
      el("p", { className: "small", textContent: "Mehrere Zutaten mit ; trennen" }),
      el("h2", { textContent: "Eigene Mindestbewertung" }), el("div", { className: "rating" }, rating, ...chips),
      el("h2", { textContent: "Rezeptlisten" }),
      tags.length ? lists : el("p", { className: "small", textContent: "Keine Rezeptlisten vorhanden" }),
      el("div", { className: "actions" }, show, reset),
      el("p", { id: "status", className: "note", textContent: statusText() }),
      fromFile ? fileButton("Neue Rezeptdatei laden", "reset plain") : null,
    ];
  }

  function fileButton(text, className) {
    const input = el("input", { type: "file", hidden: true });
    const button = el("button", { type: "button", className, textContent: text });
    button.onclick = () => input.click();
    input.onchange = () => { if (input.files[0]) importFile(input.files[0]); };
    return el("div", {}, button, input);
  }

  function startView(message) {
    $("heading").textContent = document.title;
    $("back").hidden = $("lang").hidden = true;
    main.replaceChildren(
      el("p", { className: "note", textContent: message || "Noch keine Rezepte auf diesem Gerät.\n"
        + "Wähle die Rezeptdatei aus. Sie wird nur hier gespeichert und nicht hochgeladen." }),
      fileButton("Rezepte laden", "primary"));
    if (data) {
      const back = el("button", { type: "button", className: "reset plain", textContent: "Zu den bisherigen Rezepten" });
      back.onclick = render;
      main.append(back);
    }
  }

  // Bilder zuerst, dann die Rezepte: bei einem Abbruch bleibt der alte Stand vollständig
  async function importFile(file) {
    const note = el("p", { className: "note", textContent: "Lese Rezeptdatei …" });
    main.replaceChildren(note);
    $("back").hidden = $("lang").hidden = true;
    const added = [];
    let cache;
    try {
      const fresh = await readRecipeFile(file);
      cache = await caches.open("bilder");
      const absolute = u => new URL(u, location.href).href;
      const have = new Set((await cache.keys()).map(r => r.url));
      let done = 0;
      for (const [url, blob] of fresh.images) {
        if (!have.has(absolute(url))) {
          await cache.put(url, new Response(blob, { headers: { "Content-Type": "image/jpeg" } }));
          added.push(url);
        }
        note.textContent = `Speichere Bilder: ${++done} von ${fresh.images.length}.\nBitte geöffnet lassen.`;
      }
      await (await caches.open("rezepte")).put("data.json", new Response(JSON.stringify(fresh.data)));
      const wanted = new Set(fresh.images.map(([url]) => absolute(url)));
      for (const url of have) if (!wanted.has(url)) await cache.delete(url);
      data = fresh.data;
      images = { done: wanted.size, total: wanted.size };
      if (location.hash) location.hash = ""; else render();
    } catch (e) {
      for (const url of added) await cache.delete(url).catch(() => {});
      const reason = e.name === "QuotaExceededError" ? "Der Speicher auf diesem Gerät reicht nicht aus." : e.message;
      startView("Laden nicht möglich: " + reason + (data ? "\nDie bisherigen Rezepte sind noch da." : ""));
    }
  }

  async function countImages() {
    const have = new Set((await (await caches.open("bilder")).keys()).map(r => r.url));
    const wanted = data.recipes.map(imageUrl).filter(Boolean).map(u => new URL(u, location.href).href);
    images = { done: wanted.filter(u => have.has(u)).length, total: wanted.length };
    showStatus();
  }

  function statusText() {
    const lines = [`${data.recipes.length} Rezepte`, "Stand der Datenbank: "
      + new Date(data.updated).toLocaleString("de-DE", { dateStyle: "medium", timeStyle: "short" })];
    if (images) lines.push(images.done >= images.total ? (pageStored ? "✓ Offline bereit" : "Bereite Offline-Betrieb vor …")
      : `Bilder: ${images.done} von ${images.total}. Bitte die Rezeptdatei neu laden.`);
    return lines.join("\n");
  }
  function showStatus() { if ($("status")) $("status").textContent = statusText(); }

  function picture(r, className, lazy) {
    const src = imageUrl(r);
    // Ohne sw.js ginge die Anfrage ins Internet statt in den Speicher
    if (!src || (fromFile && !navigator.serviceWorker.controller)) return null;
    const img = el("img", { className, alt: "", decoding: "async" });
    if (lazy) img.loading = "lazy";
    img.onerror = () => { img.style.visibility = "hidden"; };
    img.src = src;
    return img;
  }

  function listView(recipes) {
    if (!recipes.length)
      return [el("p", { className: "note", textContent: "Keine Rezepte gefunden.\nVersuche die Filter anzupassen." })];
    return [el("div", { className: "card" }, ...recipes.map(r => {
      const own = ownAverage(r);
      return el("a", { className: "row", href: "#" + encodeURIComponent(r.source || r.id) },
        el("div", {},
          el("strong", { textContent: r.title }),
          el("div", { className: "facts" },
            own !== null ? el("span", { className: "own", textContent: "★ " + number(own, 1) }) : null,
            r.rating !== null ? el("span", { textContent: "☆ " + number(r.rating, 1) }) : null,
            r.total_time_min !== null ? el("span", { textContent: r.total_time_min + " min" }) : null),
          el("div", { className: "tags", textContent: tagList(r).join(" · ") })),
        picture(r, "", true));
    }))];
  }

  function stars(value) {
    const on = el("span", { textContent: "★★★★★" });
    on.style.width = Math.min(100, value * 20) + "%";
    return el("div", { className: "stars" }, "★★★★★", on);
  }

  const facts = pairs => el("div", { className: "card meta" }, ...pairs.map(([label, value]) =>
    el("div", {}, el("small", { textContent: label }), String(value))));

  const stepCard = steps => el("div", { className: "card steps" }, ...steps.map(s => s.section !== undefined
    ? el("h3", { textContent: s.section })
    : el("div", { className: "step" }, el("div", { className: "num", textContent: s.num }),
         el("div", {}, ...s.parts.map(p => p.bold ? el("strong", { textContent: p.text }) : p.text)))));

  // Preise stehen immer in der Tabelle, sichtbar macht sie die Klasse "prices"
  function ingredientCard(r) {
    const cell = price => el("div", { className: price === null ? "price unknown" : "price",
      textContent: price === null ? "?" : price === false ? "–" : euro(price) });
    const rows = r.ingredients.map(i => {
      const [raw, de, , , , price] = i;
      const name = german && de || raw;
      return el("div", { className: "ingredient" }, el("div", { className: "qty", textContent: quantity(i) }),
        el("div", {}, name, name.toLowerCase() !== raw.toLowerCase() ? el("small", { textContent: raw }) : null),
        price === undefined ? null : cell(price));
    });
    if (r.cost) rows.push(el("div", { className: "ingredient total" }, el("div"),
      el("div", {}, "Gesamt", r.cost_ok ? null : el("small", { textContent: "ohne Zutaten mit „?“" })), cell(r.cost)));
    return el("div", { className: "card" }, ...rows);
  }

  function priceSwitch(card) {
    const box = el("input", { type: "checkbox", checked: localStorage.getItem("preise") === "ja" });
    const update = () => card.classList.toggle("prices", box.checked);
    box.onchange = () => { localStorage.setItem("preise", box.checked ? "ja" : "nein"); update(); };
    update();
    return el("label", {}, box, "Preise einblenden");
  }

  function recipeView(r) {
    const inGrams = r.servings >= 100;   // "670 g" statt einer Anzahl Portionen
    const ingredients = ingredientCard(r);
    const meta = [
      ["Gesamtzeit", r.total_time_min !== null && r.total_time_min + " min"],
      ["Vorbereitung", r.prep_time_min !== null && r.prep_time_min + " min"],
      [inGrams ? "Menge" : "Portionen", r.servings && r.servings + (inGrams ? " g" : "")], ["Land", r.country],
      ["Cookidoo ★", r.rating !== null && number(r.rating, 1) + (r.rating_count !== null ? ` (${r.rating_count})` : "")],
      [inGrams ? "Gesamtpreis" : "Preis pro Portion", r.cost && r.servings
        && euro(inGrams ? r.cost : r.cost / r.servings) + (r.cost_ok ? "" : " (unvollständig)")],
    ].filter(([, v]) => v);
    const steps = parseSteps(german && r.instructions_de || r.instructions);
    const tips = parseSteps(german && r.tips_de || r.tips);
    const own = ownAverage(r);
    return [
      picture(r, "photo", false),
      el("h2", { className: "title", textContent: german && r.title_de || r.title }),
      facts(meta),
      ...(r.nutrition ? [el("h2", { textContent: "Nährwerte pro " + r.nutrition.per }),
        facts(r.nutrition.values.map(([label, value, unit]) => [label,
          (unit === "kcal" && value >= 10 ? number(value, 0) : trimmed(value)) + " " + unit]))] : []),
      ...(tips.length ? [el("h2", { textContent: "Tipps" }), stepCard(tips)] : []),
      ...(r.notes ? [el("h2", { textContent: "Meine Notizen" }),
        el("div", { className: "card notes", textContent: r.notes })] : []),
      ...(own === null ? [] : [
        el("h2", { textContent: "Eigene Bewertungen" }),
        el("div", { className: "card raters" }, ...r.ratings.map(([rater, value]) =>
          el("div", {}, el("small", { textContent: rater }), stars(value), el("small", { textContent: number(value, 1) })))),
        el("p", { className: "small", textContent: `Ø ${number(own, 1)} von ${r.ratings.length} Bewerter(n)` })]),
      el("div", { className: "heading" }, el("h2", { textContent: `Zutaten (${r.ingredients.length})` }),
        r.ingredients.some(i => i[5] !== undefined) ? priceSwitch(ingredients) : null),
      ingredients,
      el("h2", { textContent: "Zubereitung" }),
      steps.length ? stepCard(steps) : el("p", { className: "small", textContent: "Keine Zubereitungsschritte vorhanden." }),
    ];
  }

  function render() {
    if (!data) return;
    if (view !== null) scroll[view] = window.scrollY;
    const target = decodeURIComponent(location.hash.slice(1));
    const recipe = target && target !== "liste"
      ? data.recipes.find(r => (r.source || String(r.id)) === target) : null;
    let heading = document.title, nodes;
    if (recipe) { heading = ""; nodes = recipeView(recipe); }
    else if (target === "liste") {
      const hits = filterRecipes(data.recipes, filter);
      heading = hits.length === 1 ? "1 Rezept" : hits.length + " Rezepte";
      nodes = listView(hits);
    } else nodes = filterView();
    main.replaceChildren(...nodes.filter(Boolean));
    $("heading").textContent = heading;
    $("back").hidden = !target;
    $("lang").hidden = !(recipe && (recipe.title_de || recipe.instructions_de));
    $("lang").textContent = german ? "Deutsch" : "Original";
    $("lang").setAttribute("aria-label", german ? "Original anzeigen" : "Deutsch anzeigen");
    if (trail.length > 1 && trail[trail.length - 2] === target) trail.pop();
    else if (trail[trail.length - 1] !== target) trail.push(target);
    const forward = depth(target) > depth(view || "");
    window.scrollTo(0, view === target ? scroll[target] || 0 : forward ? 0 : scroll[target] || 0);
    view = target;
  }
  const depth = target => !target ? 0 : target === "liste" ? 1 : 2;

  function use(fresh) {
    const typing = document.activeElement && document.activeElement.tagName === "INPUT";
    const changed = !data || JSON.stringify(fresh) !== JSON.stringify(data);
    if (changed) { data = fresh; if (!typing) render(); }
  }

  async function loadStored() {
    try {
      const stored = await (await caches.open("rezepte")).match("data.json");
      if (stored) use(await stored.json());
    } catch { /* wie ohne gespeicherte Rezepte */ }
  }

  async function load() {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 10000);   // ausgeschalteter Mac antwortet nie
    try {
      const response = await fetch("data.json", { signal: abort.signal });
      if (!response.ok) throw new Error(await response.text());
      const fresh = await response.json();
      clearTimeout(timer);
      loadedAt = Date.now();
      use(fresh);
    } catch (e) {
      clearTimeout(timer);
      if (data) return;   // vorhandene Rezepte weiter anzeigen
      const retry = el("button", { type: "button", className: "primary", textContent: "Erneut versuchen" });
      retry.onclick = () => { main.replaceChildren(el("p", { className: "note", textContent: "Lade Rezepte …" })); load(); };
      const reason = e instanceof TypeError || e.name === "AbortError"
        ? "Keine Verbindung zum Mac.\nIst der Rezept-Manager geöffnet und das iPhone im selben WLAN?" : e.message;
      main.replaceChildren(el("p", { className: "note", textContent: reason }), retry);
    }
  }

  // Eine Ebene höher, auch wenn die Seite direkt beim Rezept geöffnet wurde
  $("back").onclick = () => {
    const parent = depth(view) === 2 ? "liste" : "";
    if (trail[trail.length - 2] === parent) history.back();
    else { trail.pop(); location.replace("#" + parent); }
  };
  $("lang").onclick = () => { german = !german; render(); };
  if ("scrollRestoration" in history) history.scrollRestoration = "manual";
  window.addEventListener("hashchange", render);
  document.addEventListener("visibilitychange", () => {
    if (!fromFile && !document.hidden && Date.now() - loadedAt > 60000) load();
  });
  if (!fromFile) load();
  else if (window.isSecureContext && "caches" in window && "serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("controllerchange", render);
    navigator.serviceWorker.register("sw.js").catch(() => {});
    navigator.serviceWorker.ready.then(() => { pageStored = true; showStatus(); });
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    loadStored().then(() => data ? countImages() : startView());
  } else main.replaceChildren(el("p", { className: "note",
    textContent: "Dieser Browser kann die Rezepte nicht speichern. Bitte die Seite in Safari öffnen." }));
}

if (typeof document !== "undefined") startApp();
