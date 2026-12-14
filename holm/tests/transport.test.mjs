import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';
import { transport } from '../web-src/transport.js';

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

async function env() {
  const f = fixture();
  let user = 'a';
  globalThis.location = { protocol: 'http:', host: 'example.test', reload() {} };
  globalThis.WebSocket = class {
    constructor() { setTimeout(() => this.onopen?.(), 0); }
    send() {}
    close() {}
  };
  const requestFrom = (init) => {
    const headers = new Headers(init.headers);
    headers.set('Origin', 'http://example.test');
    return new Request('http://example.test/api/map', {
      method: 'POST',
      headers,
      body: init.body,
    });
  };
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const res = await f.serve(requestFrom(init), user);
    if (body.op === 'join') user = 'a';
    return res;
  };
  const notices = [];
  const port = transport({ scope: 'a' }, null, (m) => notices.push(m));
  const invite = await port.create(crypto.randomUUID());
  globalThis.fetch = async (_url, init) => f.serve(requestFrom(init), user);
  return { f, port: transport({ scope: 'a' }, invite, (m) => notices.push(m)), notices };
}

async function open(port) {
  await port.join();
  const renders = [];
  await port.listen((r) => renders.push(r));
  return renders;
}

async function flushTimers(port) {
  for (let i = 0; i < 60 && port.pending; i++) await tick();
  await port.flush();
}
async function waitFor(fn) {
  for (let i = 0; i < 80; i++) {
    if (fn()) return;
    await tick(20);
  }
}

test('initial annotation save preserves literal entity text', async () => {
  const { f, port } = await env();
  try {
    await open(port);
    const id = crypto.randomUUID();
    port.object(id).set({ type: 'marker', color: '#123456', name: 'A &amp; B', desc: 'C &lt; D', m_type: 'none', lat: 1, lng: 2 });
    await flushTimers(port);
    const row = f.ds.findOne('shapes', { key: id });
    assert.equal(row.shape.name, 'A &amp; B');
    assert.equal(row.shape.desc, 'C &lt; D');
  } finally {
    await port.leave();
  }
});

test('queued map detail writes advance from their acknowledged local predecessor', async () => {
  const { f, port } = await env();
  try {
    await open(port);
    port.detail('name', 'North');
    port.detail('name', 'South');
    await flushTimers(port);
    assert.equal(f.ds.find('maps', {}, { limit: 1 })[0].name, 'South');
  } finally {
    await port.leave();
  }
});

test('erase uses the revision displayed when the user clicked', async () => {
  const { f, port, notices } = await env();
  try {
    await open(port);
    const id = crypto.randomUUID();
    port.object(id).set({ type: 'marker', color: '#123456', name: 'A', desc: '', m_type: 'none', lat: 1, lng: 2 });
    await flushTimers(port);
    const room = f.ds.find('maps', {}, { limit: 1 })[0];
    const saved = f.ds.findOne('shapes', { key: id });
    f.ds.update('shapes', { id: saved.id }, { $set: { revision: room.revision + 1, shape: { ...saved.shape, name: 'B' } } });
    f.ds.update('maps', { id: room.id }, { $set: { revision: room.revision + 1 } });
    port.object(id).remove();
    await waitFor(() => !port.pending || notices.some((m) => /changed|erase/.test(m)));
    assert.ok(f.ds.findOne('shapes', { key: id }), 'stale erase must not delete newer server shape');
    assert.ok(notices.some((m) => /changed|erase/.test(m)), notices.join(' | '));
  } finally {
    await port.leave();
  }
});

test('erase queued before first local creation acknowledgement still removes the saved annotation', async () => {
  const { f, port } = await env();
  try {
    await open(port);
    const id = crypto.randomUUID();
    port.object(id).set({ type: 'marker', color: '#123456', name: 'A', desc: '', m_type: 'none', lat: 1, lng: 2 });
    port.object(id).remove();
    await flushTimers(port);
    assert.equal(f.ds.count('shapes', {}), 0);
  } finally {
    await port.leave();
  }
});

test('erase advances across its own in-flight local update', async () => {
  const { f, port, notices } = await env();
  try {
    await open(port);
    const id = crypto.randomUUID();
    port.object(id).set({ type: 'marker', color: '#123456', name: 'A', desc: '', m_type: 'none', lat: 1, lng: 2 });
    await flushTimers(port);
    port.object(id).update({ name: 'B' });
    port.object(id).remove();
    await flushTimers(port);
    assert.equal(f.ds.count('shapes', {}), 0);
    assert.ok(!notices.some((m) => /changed/.test(m)), notices.join(' | '));
  } finally {
    await port.leave();
  }
});

test('restored local shapes keep history current after a later edit', async () => {
  const { f, port } = await env();
  try {
    await open(port);
    const id = crypto.randomUUID();
    port.object(id).set({ type: 'marker', color: '#123456', name: 'A', desc: '', m_type: 'none', lat: 1, lng: 2 });
    await flushTimers(port);
    port.object(id).remove();
    await flushTimers(port);
    port.stepHistory('undo');
    await flushTimers(port);
    const restored = f.ds.find('shapes', {}, { limit: 10 })[0];
    assert.notEqual(restored.key, id);
    port.object(restored.key).update({ name: 'B' });
    await flushTimers(port);
    port.stepHistory('undo');
    await flushTimers(port);
    assert.equal(f.ds.count('shapes', {}), 0);
  } finally {
    await port.leave();
  }
});

test('undo restore rejected by capacity keeps transport editable and history retryable', async () => {
  const { f, port, notices } = await env();
  try {
    const renders = await open(port);
    const id = crypto.randomUUID();
    port.object(id).set({ type: 'marker', color: '#123456', name: 'A', desc: '', m_type: 'none', lat: 1, lng: 2 });
    await flushTimers(port);
    port.object(id).remove();
    await flushTimers(port);
    const room = f.ds.find('maps', {}, { limit: 1 })[0];
    for (let i = 0; i < 96; i++) {
      f.ds.insert('shapes', {
        room: room.id,
        key: crypto.randomUUID(),
        peer: 'peer',
        revision: room.revision,
        shape: { type: 'marker', color: '#123456', name: 'x', desc: '', complete: true, points: [[0, i]], marker: 'none', distance: 0, area: 0 },
      });
    }
    port.stepHistory('undo');
    await waitFor(() => notices.some((m) => /limit/.test(m)) && port.editable);
    assert.equal(port.editable, true);
    assert.ok(notices.some((m) => /limit/.test(m)), notices.join(' | '));
    assert.ok(renders.length);
  } finally {
    await port.leave();
  }
});
