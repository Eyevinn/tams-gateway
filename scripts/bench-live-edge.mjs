// Benchmark of the live path: writers register segments, readers list the
// newest ones. With two or more gateway instances behind one CouchDB it also
// measures how long a segment takes to show up on an instance other than the
// one that registered it (ADR-010: the `_changes` feed delay).
//
// Two sub-commands, both local only (nothing here talks to a shared stack):
//
//   node scripts/bench-live-edge.mjs fake-s3
//       A fake S3 on S3_PORT (default 9000): accepts PUT, serves GET, answers
//       bulk delete, ignores signatures. The run then measures the gateway and
//       CouchDB, not an object store.
//
//   node scripts/bench-live-edge.mjs run
//       Per flow one writer (POST /storage, PUT the object, POST /segments
//       every SEG_MS) and POLLERS readers (GET the newest 8 every SEG_MS, or a
//       long poll with LONGPOLL=1). Prints p50, p90 and max per call.
//
// Setup for the numbers quoted on a PR (the reference rig):
//
//   * a local CouchDB limited to 0.3 CPU, for example
//       docker run -d -p 5985:5984 --cpus 0.3 \
//         -e COUCHDB_USER=<USER> -e COUCHDB_PASSWORD=<PASSWORD> couchdb:3
//   * the fake S3 above
//   * one gateway per address in GATEWAYS, each on its own PORT, all with the
//     same DB_URL, DB_USERNAME, DB_PASSWORD (see .env.sample) and
//     S3_ENDPOINT_URL=http://localhost:9000
//
// Env for `run`:
//   GATEWAYS  comma-separated base URLs (default http://localhost:3500)
//   FLOWS     flows, one writer each (default 3)
//   POLLERS   readers per flow (default 4)
//   SECS      run length in seconds (default 60)
//   SEG_MS    segment length in milliseconds (default 500)
//   POLL_MS   time between a reader's GETs (default SEG_MS). The visibility
//             numbers cannot be finer than this: use 50 to measure the delay
//             between instances, or LONGPOLL=1
//   SIZE      object size in bytes (default 266000)
//   LONGPOLL  1 to read with newer_than and wait_ms instead of polling
//   API_TOKEN bearer token, when the gateway enforces one (optional)
//
// With more than one gateway, flow i is written through GATEWAYS[i % n] and
// read through GATEWAYS[(i + 1) % n], so every segment is read on another
// instance than the one that registered it. With one gateway both are the same
// and the numbers are the single-instance baseline.

import http from 'node:http';

const SEG_MS = Number(process.env.SEG_MS || 500);

if (process.argv[2] === 'fake-s3') {
  fakeS3();
} else if (process.argv[2] === 'run') {
  await run();
} else {
  console.error('usage: bench-live-edge.mjs fake-s3 | run  (see the header)');
  process.exit(2);
}

function fakeS3() {
  const port = Number(process.env.S3_PORT || 9000);
  // About one hour of three cameras at 0.5 s; the oldest object goes first.
  const max = Number(process.env.MAX_OBJECTS || 6000);
  const store = new Map();
  http
    .createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const key = (req.url || '').split('?')[0];
        if (req.method === 'PUT') {
          store.set(key, Buffer.concat(chunks));
          if (store.size > max) store.delete(store.keys().next().value);
          res.writeHead(200, { etag: '"x"' });
          return res.end();
        }
        if (req.method === 'GET' || req.method === 'HEAD') {
          const b = store.get(key);
          if (!b) {
            res.writeHead(404);
            return res.end();
          }
          res.writeHead(200, { 'content-length': b.length });
          return res.end(req.method === 'HEAD' ? undefined : b);
        }
        if (req.method === 'POST' && (req.url || '').includes('delete')) {
          res.writeHead(200, { 'content-type': 'application/xml' });
          return res.end('<?xml version="1.0"?><DeleteResult/>');
        }
        if (req.method === 'DELETE') {
          store.delete(key);
          res.writeHead(204);
          return res.end();
        }
        res.writeHead(200);
        res.end();
      });
    })
    .listen(port, 'localhost', () => console.log(`fake S3 on ${port}`));
}

async function run() {
  const gateways = (process.env.GATEWAYS || 'http://localhost:3500')
    .split(',')
    .map((g) => g.trim().replace(/\/$/, ''))
    .filter(Boolean);
  const flows = Number(process.env.FLOWS || 3);
  const pollers = Number(process.env.POLLERS || 4);
  const secs = Number(process.env.SECS || 60);
  const size = Number(process.env.SIZE || 266000);
  const longPoll = process.env.LONGPOLL === '1';
  const pollMs = Number(process.env.POLL_MS || SEG_MS);
  const token = process.env.API_TOKEN;
  const body = Buffer.alloc(size, 7);
  const now = () => performance.now();

  const tai = (ms) =>
    `${Math.floor(ms / 1000)}:${String(Math.round((ms % 1000) * 1e6)).padStart(9, '0')}`;
  const pct = (a, p) => {
    if (!a.length) return NaN;
    const s = [...a].sort((x, y) => x - y);
    return Math.round(s[Math.min(s.length - 1, Math.floor(s.length * p))]);
  };

  const m = {
    storage: [],
    put: [],
    post: [],
    get: [],
    held: [],
    vis: [],
    end: []
  };
  // object start -> when its POST returned (perf ms) and the segment's end (epoch ms)
  const registered = new Map();
  const seen = new Set();
  let errors = 0;
  const fail = (e) => {
    errors++;
    if (errors < 4) console.error(e.message);
  };

  async function call(gw, method, path, payload) {
    const headers = {};
    if (payload) headers['content-type'] = 'application/json';
    if (token) headers.authorization = `Bearer ${token}`;
    const r = await fetch(gw + path, {
      method,
      headers,
      body: payload ? JSON.stringify(payload) : undefined
    });
    const text = await r.text();
    if (!r.ok)
      throw new Error(`${method} ${path} ${r.status} ${text.slice(0, 120)}`);
    return text ? JSON.parse(text) : null;
  }

  const run = Date.now();
  const flowIds = Array.from(
    { length: flows },
    (_, i) => `bench-flow-${i}-${run}`
  );
  const writeGw = (i) => gateways[i % gateways.length];
  const readGw = (i) => gateways[(i + 1) % gateways.length];

  for (const [i, id] of flowIds.entries()) {
    await call(writeGw(i), 'PUT', `/flows/${id}`, {
      id,
      source_id: `src-${id}`,
      format: 'urn:x-nmos:format:video',
      codec: 'video/h264',
      container: 'video/mp2t',
      essence_parameters: {
        frame_width: 1280,
        frame_height: 720,
        frame_rate: { numerator: 25, denominator: 1 }
      }
    });
  }

  const stop = now() + secs * 1000;

  async function writer(i, id) {
    const gw = writeGw(i);
    let start = Math.floor(Date.now() / SEG_MS) * SEG_MS;
    while (now() < stop) {
      const end = start + SEG_MS;
      const wait = end - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      try {
        let t = now();
        const st = await call(gw, 'POST', `/flows/${id}/storage`, { limit: 1 });
        m.storage.push(now() - t);
        const mo = st.media_objects[0];
        t = now();
        const pr = await fetch(mo.put_url.url, {
          method: 'PUT',
          headers: { 'content-type': mo.put_url['content-type'] },
          body
        });
        if (!pr.ok) throw new Error(`PUT object ${pr.status}`);
        m.put.push(now() - t);
        t = now();
        await call(gw, 'POST', `/flows/${id}/segments`, {
          object_id: mo.object_id,
          timerange: `[${tai(start)}_${tai(end)})`
        });
        const done = now();
        m.post.push(done - t);
        registered.set(`${id}|${tai(start)}`, { done, end });
      } catch (e) {
        fail(e);
      }
      start = end;
    }
  }

  async function poller(i, id, phase) {
    const gw = readGw(i);
    await new Promise((r) => setTimeout(r, phase));
    let newer = '';
    while (now() < stop) {
      const t = now();
      try {
        const q = longPoll && newer ? `&newer_than=${newer}&wait_ms=5000` : '';
        const segs = await call(
          gw,
          'GET',
          `/flows/${id}/segments?limit=8&reverse_order=true&include_object_timerange=true${q}`
        );
        const t2 = now();
        if (!longPoll || !newer) m.get.push(t2 - t);
        else m.held.push(t2 - t);
        if (segs && segs[0])
          newer = segs[0].timerange.split('_')[1].replace(/[)\]]$/, '');
        const wall = Date.now();
        for (const s of segs || []) {
          const key = `${id}|${s.timerange.slice(1).split('_')[0]}`;
          const r = registered.get(key);
          if (r && !seen.has(`${key}|${phase}`)) {
            seen.add(`${key}|${phase}`);
            m.vis.push(t2 - r.done);
            m.end.push(wall - r.end);
          }
        }
      } catch (e) {
        fail(e);
      }
      const sleep = longPoll ? 0 : pollMs - (now() - t);
      if (sleep > 0) await new Promise((r) => setTimeout(r, sleep));
    }
  }

  await Promise.all([
    ...flowIds.map((id, i) => writer(i, id)),
    ...flowIds.flatMap((id, i) =>
      Array.from({ length: pollers }, (_, p) => poller(i, id, p * 137 + 53))
    )
  ]);

  const row = (name, a) =>
    `${name.padEnd(40)} n=${String(a.length).padStart(5)}  p50=${String(pct(a, 0.5)).padStart(5)}  p90=${String(pct(a, 0.9)).padStart(5)}  max=${String(pct(a, 1)).padStart(6)} ms`;
  const cross =
    gateways.length > 1 ? 'on ANOTHER instance' : 'on the same instance';
  console.log(
    `gateways=${gateways.length} flows=${flows} pollers/flow=${pollers} ${secs}s poll=${longPoll ? 'long' : `${pollMs} ms`} errors=${errors}`
  );
  console.log(row('POST /flows/:id/storage', m.storage));
  console.log(row('PUT object (fake S3)', m.put));
  console.log(row('POST /flows/:id/segments', m.post));
  console.log(row('GET segments (newest 8)', m.get));
  if (longPoll) console.log(row('long-poll request duration', m.held));
  console.log(row(`visible ${cross}, after POST returned`, m.vis));
  console.log(row(`visible ${cross}, after segment end`, m.end));
}
