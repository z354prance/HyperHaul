/* Self-hosted adapter: gives the page the same claude.use('db' | 'user' | 'downloads' | 'assets') calls it uses on claude.ai,
   backed by this server's REST API and live updates over Server-Sent Events. */
(function () {
  const listeners = new Set();
  let es;
  function live() {
    if (es) return;
    es = new EventSource('/api/events');
    es.onmessage = e => {
      let p; try { p = JSON.parse(e.data).path; } catch { return; }
      const coll = p.split('/').slice(0, -1).join('/');
      for (const l of listeners) if (l.path === p || l.path === coll) l.refresh();
    };
    es.onerror = () => {}; // EventSource reconnects by itself
  }
  const meta = { fromCache: false, hasPendingWrites: false };
  const snapDoc = (id, data) => ({ id, exists: data !== undefined, data: () => data, metadata: meta });
  async function api(url, opt) {
    const r = await fetch(url, opt);
    if (r.status === 401) { location.href = '/login.html'; throw { code: 'revoked', message: 'signed out' }; }
    if (!r.ok) throw { code: r.status === 400 ? 'invalid_argument' : 'unavailable', message: 'HTTP ' + r.status };
    return r.json();
  }
  const enc = encodeURIComponent;
  function subscribe(path, load, next, error) {
    live();
    const l = { path, refresh: () => load().then(next, e => error && error(e)) };
    listeners.add(l); l.refresh();
    return () => listeners.delete(l);
  }
  function docRef(path) {
    const id = path.split('/').pop();
    const get = () => api('/api/doc?p=' + enc(path)).then(r => snapDoc(id, r.exists ? r.data : undefined));
    return {
      id, path, get,
      set: data => api('/api/doc?p=' + enc(path), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }).then(() => {}),
      update: async data => { const s = await get(); if (!s.exists) throw { code: 'invalid_argument' }; return docRef(path).set({ ...s.data(), ...data }); },
      delete: () => api('/api/doc?p=' + enc(path), { method: 'DELETE' }).then(() => {}),
      onSnapshot: (next, error) => subscribe(path, get, next, error),
      collection: sub => collRef(path + '/' + sub),
    };
  }
  function collRef(path) {
    const get = () => api('/api/collection?p=' + enc(path)).then(rows => {
      const docs = rows.map(r => snapDoc(r.id, r.data));
      return { docs, size: docs.length, empty: !docs.length, docChanges: () => [], metadata: meta };
    });
    return {
      path, get,
      doc: id => docRef(path + '/' + (id || (Date.now().toString(36) + Math.random().toString(36).slice(2, 10)))),
      add: async data => { const r = collRef(path).doc(); await r.set(data); return r; },
      onSnapshot: (next, error) => subscribe(path, get, next, error),
    };
  }
  const assets = {
    upload: async blob => {
      const r = await fetch('/api/assets', { method: 'POST', headers: { 'Content-Type': blob.type || 'application/octet-stream' }, body: blob });
      if (r.status === 401) { location.href = '/login.html'; throw { code: 'revoked' }; }
      if (!r.ok) { let m = 'HTTP ' + r.status; try { m = (await r.json()).error || m; } catch {} throw { code: r.status === 413 ? 'quota_exceeded' : 'invalid_argument', message: m }; }
      return r.json();
    },
    list: () => api('/api/assets'),
    delete: id => api('/api/assets?id=' + enc(id), { method: 'DELETE' }).then(() => {}),
  };
  const caps = {
    assets,
    db: { doc: docRef, collection: collRef },
    user: { id: async () => 'owner', can: async () => true, canEdit: async () => true, isOwner: async () => true },
    downloads: {
      save: async ({ filename, data }) => {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(data instanceof Blob ? data : new Blob([data], { type: /\.html?$/i.test(filename) ? 'text/html' : /\.json$/i.test(filename) ? 'application/json' : 'text/csv' }));
        a.download = filename; document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      },
    },
  };
  window.claude = { use: async name => caps[name] || null };
})();
