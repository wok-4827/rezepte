"use strict";
// iPhone-Ansicht: Startseite (mit Seiten "Filter" und "Einkaufsliste") → Trefferliste → Rezept. Alle Rezepte werden einmal geladen,
// gefiltert wird hier. Im Heimnetz liefert der Mac die Rezepte. Als eigenständige Seite
// (data-source="datei") kommen sie aus einer ausgewählten Datei und werden samt Bildern im
// Browser gespeichert (Cache Storage), die Seite selbst hält sw.js bereit; nichts davon
// verlässt das Gerät. Inhalte kommen nur über textContent in die Seite, nie als HTML.

// ── Logik (ohne Seite, auch einzeln testbar) ────────────────────────────

const number = (v, digits) => v.toFixed(digits).replace(".", ",");
const euro = v => number(v, 2) + " €";
const trimmed = v => String(Math.round(v * 100) / 100).replace(".", ",");
const tagList = r => (r.tags || "").split(",").map(t => t.trim()).filter(t => t && t !== "cookidoo");
const versionList = r => (r.tm_versions || "").split(",").map(v => v.trim()).filter(Boolean);
const ownAverage = r => r.ratings.length
  ? r.ratings.reduce((sum, [, v]) => sum + v, 0) / r.ratings.length : null;

function parseRating(text) {
  const value = parseFloat(text.replace(",", "."));
  return Number.isFinite(value) ? value : null;
}

// Nährwerte und Kosten zum Filtern und Sortieren: pro Portion, Stück, Glas …, bei Rezepten
// mit Mengenangabe in Gramm einheitlich pro 100 g. null = keine Angabe.
function nutrient(label, digits) {
  return r => {
    const entry = r.nutrition && r.nutrition.values.find(v => v[0] === label);
    if (!entry) return null;
    const grams = r.nutrition.per.match(/^(\d+) (g|Gramm)$/);
    return round(grams ? entry[1] * 100 / grams[1] : entry[1], digits);
  };
}
const round = (v, digits) => Number(v.toFixed(digits));   // wie in der Anzeige
const portionCost = r => r.cost && r.servings
  ? round(r.cost / r.servings * (r.servings >= 100 ? 100 : 1), 2) : null;

// Größen für "von … bis" und zum Sortieren: [Schlüssel, Name, Einheit, Wert, Name beim Sortieren]
const MEASURES = [
  ["total", "Gesamtzeit", "min", r => r.total_time_min],
  ["prep", "Vorbereitungszeit", "min", r => r.prep_time_min],
  ["stars", "Bewertung", "★", r => r.rating === null ? null : round(r.rating, 1)],
  ["kcal", "Kalorien", "kcal", nutrient("Kalorien", 0), "Kalorien/Portion"],
  ["carbs", "Kohlenhydrate", "g", nutrient("Kohlenhydrate", 1), "Kohlenhydrate/Portion"],
  ["fat", "Fett", "g", nutrient("Fett", 1), "Fett/Portion"],
  ["protein", "Protein", "g", nutrient("Protein", 1), "Protein/Portion"],
  ["cost", "Kosten", "€", portionCost, "Kosten/Portion"],
];
const measure = key => MEASURES.find(m => m[0] === key);
const OWN = ["own", "Eigene Bewertung", "★", ownAverage];
const SORTS = [measure("stars"), OWN, ...["total", "prep", "cost", "kcal", "carbs", "fat", "protein"].map(measure)];

function inRanges(r, ranges) {
  return Object.entries(ranges || {}).every(([key, [from, to]]) => {
    const min = parseRating(from), max = parseRating(to);
    if (min === null && max === null) return true;
    const value = measure(key)[3](r);
    return value !== null && (min === null || value >= min) && (max === null || value <= max);
  });
}

// Rezepte ohne Angabe stehen immer am Ende; bei Gleichstand die besser bewerteten zuerst
function sortRecipes(recipes, { key, up }) {
  const value = (SORTS.find(s => s[0] === key) || OWN)[3];
  return recipes.map(r => [value(r), r]).sort(([a, x], [b, y]) =>
    (a === null) - (b === null) || (a === null ? 0 : up ? a - b : b - a)
    || (ownAverage(y) || 0) - (ownAverage(x) || 0) || (y.rating || 0) - (x.rating || 0)).map(([, r]) => r);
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
    && (!filter.version || versionList(r).includes(filter.version))
    && (min === null || (ownAverage(r) !== null && ownAverage(r) >= min))
    && inRanges(r, filter.ranges));
}

const imageUrl = r => r.image ? `bild/${encodeURIComponent(r.source)}.jpg?v=${r.image}` : null;

const recipeKey = r => r.source || String(r.id);
const inGrams = r => r.servings >= 100;   // "670 g" statt einer Anzahl Portionen
const rangeParts = range => range.split("-").map(v => parseFloat(v.replace(",", ".")));
const unitAmount = (v, unit) => trimmed((unit === "g" || unit === "ml") && v >= 10 ? Math.round(v) : v);

// factor: gewählte / ursprüngliche Portionen
function quantity([, , amount, range, unit], factor = 1) {
  const show = v => factor === 1 ? trimmed(v) : unitAmount(v * factor, unit);
  const value = range ? rangeParts(range).map(show).join("-") : amount === null ? "" : show(amount);
  return [value, unit].filter(Boolean).join(" ");
}

// Einkaufsliste: cart = {Rezept: Portionen}, done = {Zutat: Menge beim Abhaken}.
// Je Zutat eine Zeile, verschiedene Einheiten nebeneinander ("2 Stk. + 100 g"), bei
// Mengenbereichen zählt der größere Wert. stock: Zutaten ohne Preisberechnung (Salz, Gewürze …).
// Ändert sich die Menge einer abgehakten Zutat, ist sie wieder offen.
function shoppingItems(recipes, cart, done) {
  const items = new Map();
  for (const r of recipes) {
    if (!cart[recipeKey(r)]) continue;
    const factor = r.servings ? cart[recipeKey(r)] / r.servings : 1;
    for (const [raw, de, amount, range, unit, price, listName] of r.ingredients) {
      const name = listName || de || raw, key = name.toLowerCase();
      if (key === "wasser") continue;
      if (!items.has(key)) items.set(key, { key, name, stock: true, units: new Map(), recipes: [] });
      const item = items.get(key);
      item.stock = item.stock && price === false;
      if (!item.recipes.includes(r.title)) item.recipes.push(r.title);
      const value = range ? Math.max(...rangeParts(range)) : amount;
      if (value !== null) item.units.set(unit || "", (item.units.get(unit || "") || 0) + value * factor);
    }
  }
  return [...items.values()].map(({ units, ...item }) => {
    const text = [...units].sort(([a], [b]) => a.localeCompare(b, "de"))
      .map(([unit, v]) => [unitAmount(v, unit), unit].filter(Boolean).join(" ")).join(" + ");
    return { ...item, text, done: done[item.key] === text };
  }).sort((a, b) => a.name.localeCompare(b.name, "de"));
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
  const empty = { title: "", ingredients: "", tags: [], version: "", rating: "", ranges: {} };   // ranges: {Schlüssel: [von, bis]}
  const fromFile = document.body.dataset.source === "datei";
  let images = null;       // gespeicherte Bilder: {done, total}
  let pageStored = false;                                 // sw.js ist aktiv
  let data = null, loadedAt = 0, german = false, view = null;
  const ownVersion = () => localStorage.getItem("thermomix") || "";   // bleibt anders als die übrigen Filter gespeichert
  let filter = { ...empty, version: ownVersion() };
  try { filter = { ...filter, ...JSON.parse(sessionStorage.getItem("filter")) }; } catch { /* leer */ }
  let sorting = { key: "own", up: false };
  try { sorting = { ...sorting, ...JSON.parse(localStorage.getItem("sortierung")) }; } catch { /* Standard */ }
  let shopping = { cart: {}, done: {} };
  try { shopping = { ...shopping, ...JSON.parse(localStorage.getItem("einkauf")) }; } catch { /* leer */ }
  const portions = {};   // umgerechnete Portionen von Rezepten, die nicht auf der Einkaufsliste stehen
  const scroll = {};
  const trail = [];   // besuchte Ansichten, um "eine zurück" von "neu geöffnet" zu unterscheiden

  function el(tag, props = {}, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children.filter(c => c !== null && c !== undefined && c !== ""));
    return node;
  }
  const saveShopping = () => localStorage.setItem("einkauf", JSON.stringify(shopping));
  const saveFilter = () => sessionStorage.setItem("filter", JSON.stringify(filter));

  const activeRanges = () => Object.values(filter.ranges).filter(r => r.some(v => parseRating(v) !== null)).length;

  function textField(value, label, placeholder, mode, action) {
    const field = el("input", { type: "text", value, placeholder, autocomplete: "off",
                                enterKeyHint: "search", spellcheck: false });
    if (mode) field.inputMode = mode;
    field.setAttribute("aria-label", label);
    field.setAttribute("autocorrect", "off");
    field.oninput = () => action(field.value);
    field.onkeydown = e => { if (e.key === "Enter") { field.blur(); location.hash = "liste"; } };
    return field;
  }

  function toggle(className, text, isOn, action) {
    const b = el("button", { type: "button", className, textContent: text });
    b.update = () => b.setAttribute("aria-pressed", isOn());
    b.onclick = action;
    b.update();
    return b;
  }

  // "Rezepte anzeigen" mit Trefferzahl und "Filter zurücksetzen"; update() nach jeder Änderung
  function filterActions(isSet, clear) {
    const show = el("button", { type: "button", className: "primary" });
    show.onclick = () => { location.hash = "liste"; };
    const reset = el("button", { type: "button", className: "reset", textContent: "Filter zurücksetzen" });
    reset.onclick = () => { clear(); saveFilter(); render(); };
    const node = el("div", { className: "actions" }, show, reset);
    node.update = () => {
      saveFilter();
      show.textContent = `Rezepte anzeigen (${filterRecipes(data.recipes, filter).length})`;
      reset.hidden = !isSet();
    };
    node.update();
    return node;
  }

  // Eigene Seite hinter dem Knopf "Filter": Mindestbewertung und Bereiche von … bis
  function rangeView() {
    const actions = filterActions(() => filter.rating || activeRanges(),
      () => { filter.rating = ""; filter.ranges = {}; });
    const rating = textField(filter.rating, "Eigene Mindestbewertung", "z. B. 3,5", "decimal",
      value => { filter.rating = value; chips.forEach(c => c.update()); actions.update(); });
    const chips = ["3", "3,5", "4", "4,5"].map(v => toggle("chip", v,
      () => parseRating(filter.rating) === parseRating(v),
      () => { filter.rating = rating.value = v; chips.forEach(c => c.update()); actions.update(); }));
    const rows = MEASURES.map(([key, name, unit]) => {
      const field = (i, word) => textField((filter.ranges[key] || ["", ""])[i], `${name} ${word}`, word, "decimal", value => {
        const range = [...(filter.ranges[key] || ["", ""])];
        range[i] = value;
        filter.ranges = { ...filter.ranges, [key]: range };
        actions.update();
      });
      return el("div", { className: "range" }, el("div", {}, name, el("small", { textContent: unit })),
        field(0, "von"), field(1, "bis"));
    });
    return [
      el("h2", { textContent: "Eigene Mindestbewertung" }), el("div", { className: "rating" }, rating, ...chips),
      el("h2", { textContent: "Von … bis" }), el("div", { className: "card" }, ...rows),
      el("p", { className: "small", textContent: "Kalorien bis Kosten gelten pro Portion, Stück oder Glas, "
        + "bei Rezepten mit Mengenangabe in Gramm pro 100 g." }),
      actions,
    ];
  }

  function filterView() {
    const count = activeRanges() + (parseRating(filter.rating) !== null);
    const actions = filterActions(
      () => filter.title || filter.ingredients || filter.rating || filter.tags.length || activeRanges(),
      () => { filter = { ...empty, version: filter.version }; });
    const input = (key, label, placeholder) => textField(filter[key], label, placeholder, "",
      value => { filter[key] = value; actions.update(); });

    const tags = [...new Set(data.recipes.flatMap(tagList))].sort((a, b) => a.localeCompare(b, "de"));
    filter.tags = filter.tags.filter(t => tags.includes(t));
    const lists = el("div", { className: "card" }, ...tags.map(t => {
      const b = toggle("check", t, () => filter.tags.includes(t), () => {
        filter.tags = filter.tags.includes(t) ? filter.tags.filter(x => x !== t) : [...filter.tags, t];
        b.update();
        actions.update();
      });
      return b;
    }));
    // Neueste zuerst (TM7, TM6, TM5, TM31); Rezeptdateien älterer Versionen enthalten keine Angabe, dann entfällt die Auswahl
    const versions = [...new Set(data.recipes.flatMap(versionList))].sort().reverse();
    filter.version = versions.includes(ownVersion()) ? ownVersion() : "";
    const devices = el("div", { className: "versions" }, ...["", ...versions].map(v => {
      const box = el("input", { type: "radio", name: "version", checked: filter.version === v });
      box.onchange = () => { filter.version = v; localStorage.setItem("thermomix", v); actions.update(); };
      return el("label", {}, box, v || "Alle");
    }));
    const more = el("button", { type: "button", className: "more" }, "Filter",
      el("span", { textContent: (count ? `${count} aktiv` : "Zeit, Bewertung, Nährwerte, Kosten") + "  ›" }));
    more.onclick = () => { location.hash = "filter"; };
    const chosen = data.recipes.filter(r => shopping.cart[recipeKey(r)]).length;
    const list = el("button", { type: "button", className: "more" }, "Einkaufsliste",
      el("span", { textContent: (chosen ? chosen + (chosen === 1 ? " Rezept" : " Rezepte") : "noch leer") + "  ›" }));
    list.onclick = () => { location.hash = "einkauf"; };
    actions.update();
    return [
      ...(versions.length ? [el("h2", { textContent: "Thermomix-Version" }), devices] : []),
      el("h2", { textContent: "Titel" }), input("title", "Titel", "z. B. Risotto"),
      el("h2", { textContent: "Zutaten" }), input("ingredients", "Zutaten", "z. B. Parmesan; Sahne"),
      el("p", { className: "small", textContent: "Mehrere Zutaten mit ; trennen" }),
      more, actions, list,
      el("h2", { textContent: "Rezeptlisten" }),
      tags.length ? lists : el("p", { className: "small", textContent: "Keine Rezeptlisten vorhanden" }),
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
    const card = el("div", { className: "card" });
    const fill = () => card.replaceChildren(...rows(sortRecipes(recipes, sorting)));
    const changed = () => { localStorage.setItem("sortierung", JSON.stringify(sorting)); fill(); };
    const select = el("select", {}, ...SORTS.map(([key, name, , , long]) =>
      el("option", { value: key, textContent: long || name, selected: key === sorting.key })));
    select.onchange = () => { sorting.key = select.value; changed(); };
    const direction = (text, up) => {
      const box = el("input", { type: "radio", name: "richtung", checked: sorting.up === up });
      box.onchange = () => { sorting.up = up; changed(); };
      return el("label", {}, box, text);
    };
    fill();
    return [el("div", { className: "sort" }, el("label", {}, "Sortieren:", select),
      direction("aufsteigend", true), direction("absteigend", false)), card];
  }

  function rows(recipes) {
    // Den Wert mit anzeigen, nach dem sortiert ist, falls er nicht ohnehin in der Zeile steht
    const extra = ["stars", "own", "total"].includes(sorting.key) ? null : measure(sorting.key);
    return recipes.map(r => {
      const own = ownAverage(r);
      return el("a", { className: "row", href: "#" + encodeURIComponent(recipeKey(r)) },
        el("div", {},
          el("strong", { textContent: r.title }),
          el("div", { className: "facts" },
            own !== null ? el("span", { className: "own", textContent: "★ " + number(own, 1) }) : null,
            r.rating !== null ? el("span", { textContent: "☆ " + number(r.rating, 1) }) : null,
            r.total_time_min !== null ? el("span", { textContent: r.total_time_min + " min" }) : null,
            extra ? el("span", { className: "sorted", textContent: extraText(extra, r) }) : null,
            shopping.cart[recipeKey(r)] ? el("span", { className: "listed", textContent: "✓ Einkaufsliste" }) : null),
          el("div", { className: "tags", textContent: tagList(r).join(" · ") })),
        picture(r, "", true));
    });
  }

  function extraText([key, name, unit, value], r) {
    const v = value(r);
    if (v === null) return "ohne Angabe";
    if (key === "cost") return euro(v);
    return `${key === "prep" ? "Vorb. " : key === "kcal" ? "" : name + " "}${trimmed(v)} ${unit}`;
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

  const chosenPortions = r => shopping.cart[recipeKey(r)] || portions[recipeKey(r)] || r.servings;

  // − 4 +; bei Mengenangaben in Gramm in halben Rezepten
  function stepper(r, changed) {
    const step = inGrams(r) ? r.servings / 2 : 1, key = recipeKey(r);
    const value = el("span");
    const button = (text, label, delta) => {
      const b = el("button", { type: "button", textContent: text });
      b.setAttribute("aria-label", label);
      b.onclick = () => {
        const next = chosenPortions(r) + delta;
        if (shopping.cart[key]) { shopping.cart[key] = next; saveShopping(); } else portions[key] = next;
        update();
        changed();
      };
      return b;
    };
    const less = button("−", "Weniger", -step), more = button("+", "Mehr", step);
    const update = () => {
      value.textContent = trimmed(chosenPortions(r)) + (inGrams(r) ? " g" : "");
      less.disabled = chosenPortions(r) - step < (inGrams(r) ? step : 1);
    };
    update();
    return el("div", { className: "stepper" }, less, value, more);
  }

  function shoppingView() {
    const recipes = data.recipes.filter(r => shopping.cart[recipeKey(r)]);
    if (!recipes.length)
      return [el("p", { className: "note", textContent: "Die Einkaufsliste ist leer.\n"
        + "Öffne ein Rezept und tippe bei den Zutaten auf „Auf die Einkaufsliste“." })];
    const items = shoppingItems(data.recipes, shopping.cart, shopping.done);
    const tick = item => {
      const text = el("div", {}, item.name, el("small", { textContent: item.recipes.join(" · ") }));
      const b = toggle("buy", "", () => item.done, () => {
        if (item.done) delete shopping.done[item.key]; else shopping.done[item.key] = item.text;
        saveShopping();
        render();
      });
      b.append(text, el("div", { className: "qty", textContent: item.text }));
      return b;
    };
    const section = (title, part, hint) => part.length ? [
      el("h2", { textContent: `${title} (${part.length})` }), el("div", { className: "card" }, ...part.map(tick)),
      hint ? el("p", { className: "small", textContent: hint }) : null] : [];
    const open = items.filter(i => !i.done);
    const clear = el("button", { type: "button", className: "reset", textContent: "Einkaufsliste leeren" });
    clear.onclick = () => {
      if (!confirm("Alle Rezepte von der Einkaufsliste nehmen?")) return;
      shopping = { cart: {}, done: {} };
      saveShopping();
      render();
    };
    return [
      el("h2", { textContent: "Rezepte" }),
      el("div", { className: "card" }, ...recipes.map(r => {
        const remove = el("button", { type: "button", className: "remove", textContent: "✕" });
        remove.setAttribute("aria-label", r.title + " entfernen");
        remove.onclick = () => { setListed(r, false); render(); };
        return el("div", { className: "chosen" },
          el("a", { href: "#" + encodeURIComponent(recipeKey(r)), textContent: r.title }),
          r.servings ? stepper(r, render) : el("div"), remove);
      })),
      ...section("Einkaufen", open.filter(i => !i.stock)),
      ...section("Vorrat prüfen", open.filter(i => i.stock), "Salz, Gewürze und anderes, das du nicht in die Preise einrechnest."),
      ...section("Erledigt", items.filter(i => i.done)),
      clear,
    ];
  }

  function setListed(r, listed) {
    const key = recipeKey(r), value = chosenPortions(r) || 1;
    if (listed) shopping.cart[key] = value;
    else { delete shopping.cart[key]; portions[key] = r.servings ? value : undefined; }
    // Häkchen von Zutaten vergessen, die nicht mehr auf der Liste stehen
    const left = new Set(shoppingItems(data.recipes, shopping.cart, {}).map(i => i.key));
    for (const name of Object.keys(shopping.done)) if (!left.has(name)) delete shopping.done[name];
    saveShopping();
  }

  // Preise stehen immer in der Tabelle, sichtbar macht sie die Klasse "prices"
  function ingredientRows(r) {
    const factor = r.servings ? chosenPortions(r) / r.servings : 1;
    const cell = price => el("div", { className: price === null ? "price unknown" : "price",
      textContent: price === null ? "?" : price === false ? "–" : euro(price) });
    const rows = r.ingredients.map(i => {
      const [raw, de, , , , price] = i;
      const name = german && de || raw;
      return el("div", { className: "ingredient" }, el("div", { className: "qty", textContent: quantity(i, factor) }),
        el("div", {}, name, name.toLowerCase() !== raw.toLowerCase() ? el("small", { textContent: raw }) : null),
        price === undefined ? null : cell(price && price * factor));
    });
    if (r.cost) rows.push(el("div", { className: "ingredient total" }, el("div"),
      el("div", {}, "Gesamt", r.cost_ok ? null : el("small", { textContent: "ohne Zutaten mit „?“" })), cell(r.cost * factor)));
    return rows;
  }

  function priceSwitch(card) {
    const box = el("input", { type: "checkbox", checked: localStorage.getItem("preise") === "ja" });
    const update = () => card.classList.toggle("prices", box.checked);
    box.onchange = () => { localStorage.setItem("preise", box.checked ? "ja" : "nein"); update(); };
    update();
    return el("label", {}, box, "Preise einblenden");
  }

  function recipeView(r) {
    const ingredients = el("div", { className: "card" });
    const converted = el("p", { className: "small" });
    const fill = () => {
      ingredients.replaceChildren(...ingredientRows(r));
      converted.hidden = chosenPortions(r) === r.servings;
      converted.textContent = `Zutaten umgerechnet, das Rezept ist für ${r.servings}${inGrams(r) ? " g" : ""}. `
        + "Mengen und Zeiten in der Zubereitung sind unverändert.";
    };
    fill();
    const listed = toggle("list", "", () => Boolean(shopping.cart[recipeKey(r)]), () => {
      setListed(r, !shopping.cart[recipeKey(r)]);
      listed.update();
      name();
    });
    const name = () => { listed.textContent = shopping.cart[recipeKey(r)] ? "✓ Auf der Einkaufsliste" : "Auf die Einkaufsliste"; };
    name();
    const meta = [
      ["Gesamtzeit", r.total_time_min !== null && r.total_time_min + " min"],
      ["Vorbereitung", r.prep_time_min !== null && r.prep_time_min + " min"],
      [inGrams(r) ? "Menge" : "Portionen", r.servings && r.servings + (inGrams(r) ? " g" : "")], ["Land", r.country],
      ["Cookidoo ★", r.rating !== null && number(r.rating, 1) + (r.rating_count !== null ? ` (${r.rating_count})` : "")],
      [inGrams(r) ? "Gesamtpreis" : "Preis pro Portion", r.cost && r.servings
        && euro(inGrams(r) ? r.cost : r.cost / r.servings) + (r.cost_ok ? "" : " (unvollständig)")],
    ].filter(([, v]) => v);
    const steps = parseSteps(german && r.instructions_de || r.instructions);
    const tips = parseSteps(german && r.tips_de || r.tips);
    const own = ownAverage(r);
    return [
      versionList(r).length ? el("div", { className: "devices", textContent: versionList(r).join(", ") }) : null,
      picture(r, "photo", false),
      tagList(r).length ? el("div", { className: "lists", textContent: tagList(r).join(" · ") }) : null,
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
      el("div", { className: "card portions" },
        r.servings ? el("div", {}, inGrams(r) ? "Menge" : "Portionen", stepper(r, fill)) : null, listed),
      converted, ingredients,
      el("h2", { textContent: "Zubereitung" }),
      steps.length ? stepCard(steps) : el("p", { className: "small", textContent: "Keine Zubereitungsschritte vorhanden." }),
    ];
  }

  function render() {
    if (!data) return;
    if (view !== null) scroll[view] = window.scrollY;
    const target = decodeURIComponent(location.hash.slice(1));
    const recipe = depth(target) === 2 ? data.recipes.find(r => recipeKey(r) === target) : null;
    let heading = document.title, nodes;
    if (recipe) { heading = ""; nodes = recipeView(recipe); }
    else if (target === "liste") {
      const hits = filterRecipes(data.recipes, filter);
      heading = hits.length === 1 ? "1 Rezept" : hits.length + " Rezepte";
      nodes = listView(hits);
    } else if (target === "filter") { heading = "Filter"; nodes = rangeView(); }
    else if (target === "einkauf") { heading = "Einkaufsliste"; nodes = shoppingView(); }
    else nodes = filterView();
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
  const depth = target => !target ? 0 : ["liste", "filter", "einkauf"].includes(target) ? 1 : 2;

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
    const parent = depth(view) < 2 ? "" : trail[trail.length - 2] === "einkauf" ? "einkauf" : "liste";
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
