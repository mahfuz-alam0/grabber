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

async function readWords(worker, image) {
  const { data } = await worker.recognize(image, {}, { blocks: true });
  return data.blocks
    .flatMap((b) => b.paragraphs.flatMap((p) => p.lines.flatMap(keepWords)))
    .map((w) => {
      const t = w.text.trim();
      return { t, c: w.confidence, b: bounds(w, t), ...w.bbox };
    });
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
// confident text; ties go to the earlier pass) count only if the word is very sure.
function mergeWords(...passes) {
  const sum = (ws, floor) => ws.reduce((s, w) => s + (w.c - floor) * letters(w.t), 0);
  const most = (reads, floor) => reads.reduce((a, b) => (sum(b, floor) > sum(a, floor) ? b : a));
  const base = passes.indexOf(most(passes, 0));
  let spots = [];
  passes.forEach((ws, p) => {
    for (const w of ws) {
      if (p !== base && w.c < 50) continue;
      const same = (s) => s.some((o) => o.p !== p && overlap(o.w, w) > 0.2);
      spots = [...spots.filter((s) => !same(s)), [{ p, w }, ...spots.filter(same).flat()]];
    }
  });
  return spots.flatMap((s) => {
    const reads = passes.map((_, p) => s.filter((o) => o.p === p).map((o) => o.w));
    const best = most(reads, 60);
    if (!reads[base].length) return best.filter((w) => w.c >= 80 && letters(w.t) > 1);
    // A near tie is noise ("Kina" 93 vs "Kino" 91), so stay with the base.
    return sum(best, 60) > 1.1 * sum(reads[base], 60) ? best : reads[base];
  });
}

async function scan({ images, psm }) {
  const worker = await workerReady;
  await worker.setParameters({
    tessedit_pageseg_mode: String(psm),
    preserve_interword_spaces: '1',
  });
  const passes = [];
  for (const name of ['ink', 'edge', 'hat', 'box', 'gray']) {
    passes.push(await readWords(worker, images[name]).catch(() => []));
  }
  return { words: mergeWords(...passes) };
}

function copyText(text) {
  const area = document.getElementById('clip');
  area.value = text;
  area.select();
  const ok = document.execCommand('copy');
  area.value = '';
  return ok;
}
