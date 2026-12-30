'use strict';
// Exercises nearby devices on localhost: discovery, approve / decline, one-time approval,
// reconnecting without asking, impersonation, and requests from web pages.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocket } = require('ws');
const { Nearby } = require('../lib/nearby');
const { JsonStore } = require('../lib/store');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-nearby-'));
const UDP = { laptop: 47891, desk: 47892, fake: 47893 };
const wait = (emitter, event) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error(`timed out waiting for ${event}`)), 15000);
  emitter.once(event, (v) => { clearTimeout(t); resolve(v); });
});
const until = async (what, test) => {
  for (let i = 0; i < 300; i++) { if (test()) return; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error(`timed out: ${what}`);
};

async function open(name, peer) {
  const dir = path.join(root, name);
  const n = new Nearby({ dir, store: new JsonStore(dir), name, udpPort: UDP[name], tcpPort: 0, targets: [{ address: '127.0.0.1', port: UDP[peer] }] });
  n.on('log', (l) => console.log(`  ${name}: ${l}`));
  await n.start();
  return n;
}
const find = (n, id) => n.devices().find((d) => d.id === id);

(async () => {
  let laptop = await open('laptop', 'desk');
  let desk = await open('desk', 'laptop');
  const L = laptop.identity.id, D = desk.identity.id;

  console.log('1. they find each other');
  await until('discovery', () => find(laptop, D)?.online && find(desk, L)?.online);

  console.log('2. declined');
  let req = wait(desk, 'request');
  laptop.connect(D);
  desk.answer((await req).requestId, 'no');
  await until('declined', () => find(laptop, D).note === 'declined');
  assert.strictEqual(desk.incoming.size, 0);

  console.log('3. allowed once: same code on both screens, nothing remembered');
  req = wait(desk, 'request');
  laptop.connect(D);
  let r = await req;
  await until('code', () => find(laptop, D).code);
  assert.strictEqual(find(laptop, D).code, r.code);
  assert.match(r.code, /^\d{3} \d{3}$/);
  let joined = Promise.all([wait(desk, 'peer-joined'), wait(laptop, 'peer-joined')]);
  desk.answer(r.requestId, 'once');
  await joined;
  assert.strictEqual(find(desk, L).trusted, false);
  assert.strictEqual(find(laptop, D).auto, false);

  console.log('4. messages both ways');
  let msg = wait(desk, 'message');
  laptop.send(`near-out:${D}`, { t: 'sdp', n: 1 });
  assert.deepStrictEqual(await msg, { id: `near-in:${L}`, msg: { t: 'sdp', n: 1 } });
  msg = wait(laptop, 'message');
  desk.send(`near-in:${L}`, { t: 'ice', n: 2 });
  assert.deepStrictEqual(await msg, { id: `near-out:${D}`, msg: { t: 'ice', n: 2 } });
  laptop.disconnect(D, 'out');
  await until('stopped', () => !desk.incoming.size);

  console.log('5. always allowed');
  req = wait(desk, 'request');
  laptop.connect(D);
  joined = wait(laptop, 'peer-joined');
  desk.answer((await req).requestId, 'always');
  await joined;
  assert.strictEqual(find(laptop, D).auto, true);

  console.log('6. reconnects by itself after the desk restarts, without asking');
  desk.stop();
  await until('lost', () => !laptop.outgoing.get(D)?.accepted);
  await new Promise((res) => setTimeout(res, 300));
  desk = await open('desk', 'laptop');
  desk.on('request', () => assert.fail('a remembered device must not ask again'));
  await wait(desk, 'peer-joined');

  console.log('7. ... and after the laptop restarts');
  laptop.stop();
  await until('gone', () => !desk.incoming.size);
  await new Promise((res) => setTimeout(res, 300));
  laptop = await open('laptop', 'desk');
  await wait(desk, 'peer-joined');

  console.log('8. stopping at the desk is respected');
  desk.disconnect(L, 'in');
  await until('paused', () => laptop.paused.has(D));
  await new Promise((res) => setTimeout(res, 4500));
  assert.strictEqual(desk.incoming.size, 0);

  console.log('9. another PC cannot pose as the desk');
  const fake = await open('fake', 'laptop');
  laptop.seen.set(D, { name: 'desk', address: '127.0.0.1', port: fake.port, at: Date.now() + 60000 });
  desk.setVisible(false); // stop its beacons from correcting the address
  await new Promise((res) => setTimeout(res, 200));
  laptop.seen.set(D, { name: 'desk', address: '127.0.0.1', port: fake.port, at: Date.now() + 60000 });
  laptop.connect(D);
  await until('refused', () => find(laptop, D).note === 'a different device answered');
  assert.strictEqual(laptop.outgoing.size, 0);

  console.log('10. web pages and hidden PCs are refused');
  const refused = (port, opts) => new Promise((res, rej) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, opts);
    ws.on('open', () => rej(new Error('was let in')));
    ws.on('error', res);
  });
  await refused(fake.port, { origin: 'https://example.com' });
  await refused(desk.port, {});

  for (const n of [laptop, desk, fake]) n.stop();
  console.log('all nearby checks passed');
})().then(() => 0, (err) => { console.error('FAILED:', err); return 1; })
  .then((code) => { fs.rmSync(root, { recursive: true, force: true }); process.exit(code); });
