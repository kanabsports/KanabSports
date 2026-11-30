const byId = id => document.getElementById(id);
const button = byId('uploadBill');
const picker = byId('billFile');
button.onclick = () => picker.click();

let reader;
function loadReader() {
  if (!reader) reader = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
    script.integrity = 'sha384-GJqSu7vueQ9qN0E9yLPb3Wtpd7OrgK8KmYzC8T1IysG1bcvxvIO4qtYR/D3A991F';
    script.crossOrigin = 'anonymous';
    script.onload = resolve;
    script.onerror = reject;
    document.head.append(script);
  }).catch(error => { reader = null; throw error; });
  return reader;
}

function readBill(text) {
  const money = /\$\s*([\d,]+\.\d{2})/;
  const lines = text.split(/\n/).map(line => line.trim()).filter(Boolean);
  const total = [/\bcharged\b/i, /\b(amount paid|total paid|grand total|payment amount)\b/i, /^total\b/i, /^amount due\b/i]
    .map(label => lines.map((line, i) => label.test(line) && (line.match(money) || lines[i + 1]?.match(/^\s*\$\s*([\d,]+\.\d{2})/))).find(Boolean))
    .find(Boolean);
  const rawDate = text.match(/\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+20\d{2}\b/i)?.[0] ||
    text.match(/\b(?:20\d\d-\d\d-\d\d|\d{1,2}\/\d{1,2}\/20\d\d)\b/)?.[0];
  const parsed = rawDate && new Date(rawDate + ' 12:00:00 GMT');
  const shop = text.match(/your Shopify store,\s*([^,\n]+)/i)?.[1]?.trim();
  const vendor = /\bShopify\b/i.test(text) ? 'Shopify' : text.match(/^(?:vendor|merchant|billed by|from)\s*:\s*(.+)$/im)?.[1]?.trim() || '';
  const reference = text.match(/Shopify\s*\*\s*(\d+)/i)?.[1];
  const tax = lines.find(line => /\btax\b/i.test(line))?.match(money)?.[0];
  const item = lines.find(line => /subscription/i.test(line) && money.test(line));
  return {vendor, amount:total?.[1]?.replaceAll(',', '') || '', date:parsed && Number.isFinite(+parsed) ? parsed.toISOString().slice(0,10) : '',
    description:[shop, item, tax && 'Tax ' + tax, reference && 'Bill ' + reference].filter(Boolean).join(' · ') || (vendor ? vendor + ' bill' : '')};
}

picker.onchange = async () => {
  const file = picker.files[0];
  picker.value = '';
  if (!file) return;
  const status = byId('billStatus');
  if (file.size > 12 * 1024 * 1024) {status.textContent = ' Choose an image under 12 MB.'; return;}
  button.disabled = true;
  status.textContent = ' Reading screenshot…';
  let worker;
  try {
    await loadReader();
    worker = await Tesseract.createWorker('eng', 1, {
      workerPath:'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/worker.min.js',
      corePath:'https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.0',
      langPath:'https://tessdata.projectnaptha.com/4.0.0'
    });
    const {data} = await worker.recognize(file);
    if (!data.text.trim()) throw Error();
    const bill = readBill(data.text);
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()));
    const hex = Array.from(hash.slice(0,16), b => b.toString(16).padStart(2,'0')).join('');
    openBusinessEntry('expense');
    const form = byId('businessEntry');
    form.dataset.requestId = hex.replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5');
    for (const [key,value] of Object.entries(bill)) form.elements[key].value = value;
    if (!bill.vendor || !/shopify/i.test(bill.vendor)) form.elements.category.value = '';
    byId('entryTitle').textContent = 'Review billing screenshot';
    byId('entryStatus').textContent = 'Check the date, vendor and amount before saving.';
    status.textContent = '';
  } catch {status.textContent = ' Could not read this image. Try a clearer screenshot or use Add Expense.';}
  finally {button.disabled = false; if (worker) await worker.terminate();}
};
