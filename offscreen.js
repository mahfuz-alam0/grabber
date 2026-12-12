const libUrl = chrome.runtime.getURL('lib/');

const workerReady = Tesseract.createWorker('deu+eng', 1, {
  workerPath: libUrl + 'worker.min.js',
  corePath: libUrl + 'core',
  langPath: libUrl + 'lang',
  workerBlobURL: false,
  cacheMethod: 'none',
});

let queue = Promise.resolve();

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return;

  if (msg.type === 'scan') {
    const job = queue.then(() => scan(msg));
    queue = job.catch(() => {});
    job.then(sendResponse, (err) => sendResponse({ error: String(err?.message ?? err) }));
    return true;
  }

  if (msg.type === 'copy') {
    sendResponse({ ok: copyText(msg.text) });
  }
});

// Words Tesseract is sure about; single stray glyphs need very high confidence. Threshold is 50
// because superscripts (footnote digits) drag a word's score down ("bald⁵" scored 58).
// Punctuation-only tokens ("...", "—") count only when confident and not a lone mark.
function isWord(w) {
  const t = w.text.trim();
  const n = letters(t);
  if (!n) return t.length > 1 && w.confidence >= 80;
  return w.confidence >= 50 && (n > 1 || w.confidence >= 85);
}

const letters = (t) => t.replace(/[^\p{L}\p{N}]/gu, '').length;

// A line with a confident word is real text, so its weak words are real too: keep them rather than
// leave holes mid-line. A footnote superscript can drop a correctly read word to 0 ("bald⁵").
function keepWords(line) {
  const strong = line.words.some((w) => w.confidence >= 80 && letters(w.text) > 1);
  return line.words.filter((w) => isWord(w) || (strong && (letters(w.text) > 1 || (w.confidence >= 30 && w.text.trim()))));
}

// x positions of the n+1 gaps around a word's n characters, so the UI can place a caret between
// any two letters. Falls back to an even split if Tesseract's symbol count does not match.
function bounds(w, text) {
  const n = Array.from(text).length;
  const { x0, x1 } = w.bbox;
  const sym = w.symbols ?? [];
  const b = [x0];
  for (let i = 1; i < n; i++) {
    const cut = sym.length === n ? (sym[i - 1].bbox.x1 + sym[i].bbox.x0) / 2 : x0 + ((x1 - x0) * i) / n;
    b.push(Math.min(x1, Math.max(b[i - 1], cut)));
  }
  b.push(x1);
  return b;
}

// Tesseract reads a sans-serif capital I as "|". A real pipe drops below the baseline. Otherwise it
// is an I if it stands at full capital height no taller than the other words in its line, and the
// edge of a caption box (dropped) if it rises above them or has no words beside it.
function readPipe(t, w, line) {
  const base = line.baseline;
  if (t !== '|' || !base || !line.rowAttributes) return t;
  const { rowHeight, descenders } = line.rowAttributes;
  const { x0, y0, x1, y1 } = w.bbox;
  const y = base.y0 + ((base.y1 - base.y0) * ((x0 + x1) / 2 - base.x0)) / (base.x1 - base.x0 || 1);
  const top = Math.min(...line.words.filter((o) => o !== w && letters(o.text)).map((o) => o.bbox.y0));
  if (y1 > y + descenders / 2 || y1 - y0 < 0.7 * (rowHeight - descenders)) return t;
  return y0 < top - 0.05 * (y1 - y0) ? '' : 'I';
}

async function readWords(worker, image) {
  const { data } = await worker.recognize(image, {}, { blocks: true });
  return data.blocks.flatMap((b) =>
    b.paragraphs.flatMap((p) =>
      p.lines.flatMap((line) =>
        keepWords(line).flatMap((w) => {
          // A lone low quote is a comma split off its word (by a highlight box's padding): a real
          // opening quote sticks to the word after it.
          const t = readPipe(w.text.trim().replace(/^‚,?$/, ','), w, line);
          return t ? [{ t, c: w.confidence, b: bounds(w, t), ...w.bbox }] : [];
        }),
      ),
    ),
  );
}

// Share of the smaller box covered by the overlap (1 = one box inside the other).
function overlap(a, b) {
  const w = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const h = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  if (w <= 0 || h <= 0) return 0;
  return (w * h) / Math.min((a.x1 - a.x0) * (a.y1 - a.y0), (b.x1 - b.x0) * (b.y1 - b.y0));
}

// Passes in priority order: text-fill-only images first (best on captions over video), the
// plain grey image last (covers dark text on light backgrounds). Words that overlap across passes
// are readings of the same spot, so the pass that reads the most there wins it ("kommt" beats "kom",
// "Das" + "Geld" beats "DasGeldko"). Spots the base missed (the base is the pass with the most
// text read above 60% confidence, so junk read at low confidence cannot make a pass the base; ties
// go to the earlier pass) count only if the word is very sure and either another pass read it there
// too or it sits beside a word the base read (on its row, closer than a column gutter); a lone
// reading off to the side is background noise. So is punctuation with no word beside it ("—", ">"),
// and a short token (an icon read as "Q", "©", "3") far taller than the real words around it.
function mergeWords(passes, boxes, boxPass) {
  // Inside a caption box only the box pass sees the text the right way round; the others read it
  // inverted, as confident junk ("(37733."), so there the box pass's reading stands however unsure.
  const inBox = (w) => boxes.some((b) => overlap(w, b) > 0.5);
  passes = passes.map((ws, p) => (p === boxPass ? ws : ws.filter((w) => !inBox(w))));
  const sum = (ws, floor) => ws.reduce((s, w) => s + (w.c - floor) * letters(w.t), 0);
  const most = (reads, floor) => reads.reduce((a, b) => (sum(b, floor) > sum(a, floor) ? b : a));
  const base = passes.indexOf(most(passes, 60));
  let spots = [];
  passes.forEach((ws, p) => {
    for (const w of ws) {
      if (p !== base && w.c < 50) continue;
      const same = (s) => s.some((o) => o.p !== p && overlap(o.w, w) > 0.2);
      spots = [...spots.filter((s) => !same(s)), [{ p, w }, ...spots.filter(same).flat()]];
    }
  });
  const beside = (a, b) =>
    Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) > 0.5 * Math.min(a.y1 - a.y0, b.y1 - b.y0) &&
    Math.max(a.x0 - b.x1, b.x0 - a.x1) < 2 * Math.max(a.y1 - a.y0, b.y1 - b.y0);
  const missed = [];
  const words = spots.flatMap((s) => {
    const reads = passes.map((_, p) => s.filter((o) => o.p === p).map((o) => o.w));
    if (reads[boxPass]?.some(inBox)) return reads[boxPass];
    const best = most(reads, 60);
    if (!reads[base].length) {
      const seen = reads.filter((ws) => ws.some((w) => w.c >= 80)).length;
      missed.push(...best.filter((w) => (w.c >= 80 && letters(w.t) > 1) || (inBox(w) && letters(w.t))).map((w) => ({ w, seen })));
      return [];
    }
    // A near tie is noise ("Kina" 93 vs "Kino" 91), so stay with the base.
    const chosen = sum(best, 60) > 1.1 * sum(reads[base], 60) ? best : reads[base];
    // OCR drops an umlaut far more often than it invents one ("spater" vs "später"), so a reading
    // that differs only in accents and is nearly as sure wins.
    const nfd = (ws) => ws.map((w) => w.t).join(' ').normalize('NFD');
    const plain = (ws) => nfd(ws).replace(/\p{M}/gu, '');
    const accented = (ws) => ws.length && plain(ws) === plain(chosen) && nfd(ws).length > nfd(chosen).length && sum(ws, 60) >= 0.9 * sum(chosen, 60);
    return reads.find(accented) ?? chosen;
  });
  words.push(...missed.filter(({ w, seen }) => seen > 1 || words.some((o) => beside(o, w))).map(({ w }) => w));
  const real = words.filter((w) => letters(w.t) > 2);
  const fits = (w) => {
    const by = real.filter((o) => Math.min(o.y1, w.y1) > Math.max(o.y0, w.y0) && Math.max(o.x0 - w.x1, w.x0 - o.x1) < 3 * (o.y1 - o.y0));
    if (letters(w.t) > 2 || !by.length) return true;
    return w.y1 - w.y0 <= 1.4 * by.map((o) => o.y1 - o.y0).sort((a, b) => a - b)[by.length >> 1];
  };
  return words.filter((w) => fits(w) && (letters(w.t) || w.c >= 95 || words.some((o) => letters(o.t) && beside(o, w))));
}

async function scan({ images, boxes = [], psm }) {
  const worker = await workerReady;
  await worker.setParameters({
    tessedit_pageseg_mode: String(psm),
    preserve_interword_spaces: '1',
  });
  const passes = [];
  const names = ['ink', 'edge', 'hat', 'box', 'gray'];
  for (const name of names) {
    passes.push(await readWords(worker, images[name]).catch(() => []));
  }
  return { words: mergeWords(passes, boxes, names.indexOf('box')) };
}

function copyText(text) {
  const area = document.getElementById('clip');
  area.value = text;
  area.select();
  const ok = document.execCommand('copy');
  area.value = '';
  return ok;
}
