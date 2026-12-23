// db.js — thin IndexedDB wrapper. One object store, keyed by product name.
// Each record: { name, firstUploadedAt, lastUpdatedAt, sourceFileName,
//   rows: [{ymKey, year, month, sales, qty, orderCount, totalCustomers, newCustomers, existingCustomers}],
//   notes: { [ymKey]: string },    // free-text notes on specific months, e.g. spike explanations
//   // only for series loaded from products.json:
//   accounting, salesType, active, skus: [{code, name, active, rows: [[ymKey, sales, qty, lines, ...buyers]]}],
//   and on rows: buyers = [店舗新規, 商品初回, 継続, 復帰, 再購入, 新顔再購入],
//   ch = {受注方法コード: 売上金額}; SKUs also carry ch = {ymKey: {受注方法コード: 売上金額}} }

const SalesDB = (() => {
  const DB_NAME = 'sales-ledger';
  const DB_VERSION = 1;
  const STORE = 'products';
  let dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          db.createObjectStore(STORE, { keyPath: 'name' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  async function put(record) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(record);
      tx.oncomplete = () => resolve(record);
      tx.onerror = () => reject(tx.error);
    });
  }

  async function getAll() {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  async function get(name) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).get(name);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  function rowsEqual(a, b) {
    return a.sales === b.sales && a.qty === b.qty && a.orderCount === b.orderCount
      && a.totalCustomers === b.totalCustomers && a.newCustomers === b.newCustomers
      && a.existingCustomers === b.existingCustomers
      && JSON.stringify(a.buyers) === JSON.stringify(b.buyers)
      && JSON.stringify(a.ch) === JSON.stringify(b.ch);
  }

  // Upsert by year-month: re-uploading a product (whether the export is the
  // full history again or just recent months) merges cleanly instead of
  // wholesale replacing. Returns a summary of what changed.
  // Series metadata from products.json. Absent on .xlsx uploads, so an xlsx
  // re-upload keeps whatever a bundle set earlier.
  const META_KEYS = ['accounting', 'salesType', 'active', 'skus'];
  function pickMeta(incoming, existing) {
    const meta = {};
    META_KEYS.forEach((k) => {
      if (incoming[k] !== undefined) meta[k] = incoming[k];
      else if (existing && existing[k] !== undefined) meta[k] = existing[k];
    });
    return meta;
  }

  // replaceThrough (products.json only): the file holds the full history up to this 月度, so stored
  // months up to it that the file no longer has are dropped instead of kept.
  async function mergeAndPut(incoming, { replaceThrough = null } = {}) {
    const existing = await get(incoming.name);
    const now = new Date().toISOString();

    if (!existing) {
      const record = {
        name: incoming.name,
        firstUploadedAt: now,
        lastUpdatedAt: now,
        sourceFileName: incoming.sourceFileName,
        rows: incoming.rows,
        notes: {},
        ...pickMeta(incoming, null),
      };
      await put(record);
      return { record, isNew: true, added: incoming.rows.length, updated: 0, unchanged: 0 };
    }

    const byKey = {};
    const incomingKeys = new Set(incoming.rows.map((r) => r.ymKey));
    const replace = replaceThrough && existing.skus !== undefined;
    let dropped = 0;
    existing.rows.forEach((r) => {
      if (replace && r.ymKey <= replaceThrough && !incomingKeys.has(r.ymKey)) dropped++;
      else byKey[r.ymKey] = r;
    });

    let added = 0, updated = 0, unchanged = 0;
    incoming.rows.forEach((r) => {
      const prev = byKey[r.ymKey];
      if (!prev) added++;
      else if (!rowsEqual(prev, r)) updated++;
      else unchanged++;
      byKey[r.ymKey] = r; // incoming always wins on conflict
    });

    const mergedRows = Object.values(byKey).sort((a, b) => (a.year - b.year) || (a.month - b.month));
    const record = {
      name: existing.name,
      firstUploadedAt: existing.firstUploadedAt || now,
      lastUpdatedAt: now,
      sourceFileName: incoming.sourceFileName,
      rows: mergedRows,
      notes: existing.notes || {},
      ...pickMeta(incoming, existing),
    };
    await put(record);
    return { record, isNew: false, added, updated, unchanged, dropped };
  }

  // Is this products.json at least as recent as the one already loaded? Only then may it remove data.
  async function isCurrentBundle(dataThrough) {
    if (!dataThrough) return false;
    const stored = (await getAll()).filter((p) => p.skus !== undefined);
    return stored.every((p) => p.rows.every((r) => r.ymKey <= dataThrough));
  }

  // After a products.json import: remove series that came from an earlier products.json and are not
  // in this one (renamed or merged 中区分), otherwise their sales count twice. Their notes move to
  // the series that now holds most of their SKUs; a series with notes and no such successor stays.
  // .xlsx uploads (no skus) are never touched.
  async function removeRetired(series) {
    const names = new Set(series.map((s) => s.name));
    const owner = new Map();
    series.forEach((s) => (s.skus || []).forEach((k) => owner.set(k.code, s.name)));
    const removed = [];
    for (const p of await getAll()) {
      if (p.skus === undefined || names.has(p.name)) continue;
      const votes = {};
      p.skus.forEach((k) => { const o = owner.get(k.code); if (o) votes[o] = (votes[o] || 0) + 1; });
      const movedTo = Object.keys(votes).sort((a, b) => votes[b] - votes[a])[0] || null;
      const notes = Object.entries(p.notes || {});
      if (notes.length) {
        if (!movedTo) continue;
        const target = await get(movedTo);
        const merged = { ...(target.notes || {}) };
        notes.forEach(([ym, note]) => {
          const text = `［${p.name}］${note}`;
          merged[ym] = merged[ym] ? `${merged[ym]}\n${text}` : text;
        });
        await put({ ...target, notes: merged });
      }
      await remove(p.name);
      removed.push({ name: p.name, movedTo, notes: notes.length });
    }
    return removed;
  }

  // Set (or clear, if note is empty) the note for a specific product+month.
  // Returns the updated record, or null if the product doesn't exist.
  async function setNote(name, ymKey, note) {
    const existing = await get(name);
    if (!existing) return null;
    const notes = { ...(existing.notes || {}) };
    const trimmed = (note || '').trim();
    if (trimmed) notes[ymKey] = trimmed;
    else delete notes[ymKey];
    const record = { ...existing, notes };
    await put(record);
    return record;
  }

  async function remove(name) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).delete(name);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  return { put, mergeAndPut, isCurrentBundle, removeRetired, setNote, getAll, get, remove };
})();
