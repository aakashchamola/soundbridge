'use strict';
// Nearby devices: find other SoundBridge PCs on the same network and connect to them
// with a request the other person approves, instead of an address and a password.
//
// Discovery   Every open SoundBridge broadcasts a small UDP beacon {id, name, port}.
//             Beacons are only hints: nothing in them is trusted.
// Identity    Every install owns an Ed25519 key. A device id is the hash of its public
//             key, so "remembered" means "holds that private key", not a name or an IP.
// Handshake   One WebSocket per direction of audio; the initiator is the sender (I),
//             the other side is the receiver (R).
//
//   I -> R  {t:'near1', v, commit}      commit = SHA-256(ephI || nonceI)
//   R -> I  {t:'near2', eph, nonce}
//   I -> R  {t:'near3', eph, nonce}     R checks the commitment
//             both: X25519 -> HKDF(transcript) -> one key per direction + a 6-digit code
//   I -> R  enc{t:'id', pub, sig, name}   sig = Ed25519(role || transcript)
//   R -> I  enc{t:'id', pub, sig, name}
//   R -> I  enc{t:'accepted', remembered} | enc{t:'declined', why}
//   I <-> R enc{t:'sig', msg}           SDP / ICE for the renderer
//
// The commitment stops a machine in the middle from searching for keys that give both
// screens the same code, so comparing the codes on first contact is meaningful.

const crypto = require('crypto');
const dgram = require('dgram');
const fs = require('fs');
const os = require('os');
const path = require('path');
const EventEmitter = require('events');
const { WebSocketServer, WebSocket } = require('ws');
const { Channel, parseJson, describeRemote } = require('./signaling');

const NEARBY_PROTOCOL = 1;
const NEARBY_PORT = 47801; // UDP beacons, and TCP requests when it is free
const BEACON_MS = 2000;
const SEEN_FOR_MS = 9000;
const HANDSHAKE_MS = 10000;
const APPROVAL_MS = 60000;
const PING_MS = 5000;
const MAX_PENDING = 8;   // sockets that have not been accepted yet
const MAX_REQUESTS = 3;  // questions on screen at once
const MAX_DEVICES = 64;

const b64 = (buf) => buf.toString('base64');
const sha256 = (...parts) => crypto.createHash('sha256').update(Buffer.concat(parts)).digest();
const cleanName = (s, fallback) => (String(s || '').replace(/[\p{Cc}\p{Cf}]/gu, '').trim() || fallback).slice(0, 64);

function idOf(pubDer) { return sha256(pubDer).toString('hex').slice(0, 32); }

function bytes(value, length) {
  const buf = Buffer.from(typeof value === 'string' ? value : '', 'base64');
  if (buf.length !== length) throw new Error('malformed handshake');
  return buf;
}

function loadIdentity(dir) {
  const file = path.join(dir, 'identity.json');
  let pem = null;
  try { pem = JSON.parse(fs.readFileSync(file, 'utf8')).privateKey; }
  catch (err) { if (err.code !== 'ENOENT') throw new Error(`cannot read ${file}: ${err.message}`); }
  if (!pem) {
    pem = crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ privateKey: pem }), { mode: 0o600 });
  }
  const privateKey = crypto.createPrivateKey(pem);
  const pub = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  return { privateKey, pub, id: idOf(pub) };
}

// Raw 32-byte X25519 public keys on the wire.
const X25519_SPKI = Buffer.from('302a300506032b656e032100', 'hex');
function newEphemeral() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('x25519');
  return { privateKey, raw: publicKey.export({ type: 'spki', format: 'der' }).subarray(-32), nonce: crypto.randomBytes(32) };
}

function deriveSession(own, peerRaw, transcript) {
  const publicKey = crypto.createPublicKey({ key: Buffer.concat([X25519_SPKI, peerRaw]), format: 'der', type: 'spki' });
  const shared = crypto.diffieHellman({ privateKey: own.privateKey, publicKey });
  const derive = (label, n) => Buffer.from(crypto.hkdfSync('sha256', shared, transcript, `soundbridge-near-${label}`, n));
  const code = String(derive('code', 8).readBigUInt64BE() % 1000000n).padStart(6, '0');
  return { i2r: derive('i2r', 32), r2i: derive('r2i', 32), code: `${code.slice(0, 3)} ${code.slice(3)}` };
}

const transcriptOf = (commit, ephR, nonceR, ephI, nonceI) => sha256(Buffer.from('soundbridge-near-v1'), commit, ephR, nonceR, ephI, nonceI);

function identityMessage(identity, role, transcript, name) {
  const sig = crypto.sign(null, Buffer.concat([Buffer.from(role), transcript]), identity.privateKey);
  return { t: 'id', pub: b64(identity.pub), sig: b64(sig), name };
}

function verifyIdentity(msg, role, transcript) {
  if (msg.t !== 'id') throw new Error('bad handshake');
  const der = Buffer.from(String(msg.pub || ''), 'base64');
  const key = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('bad identity key');
  // Hash the canonical encoding, so one key can never have two ids.
  const canonical = key.export({ type: 'spki', format: 'der' });
  if (!crypto.verify(null, Buffer.concat([Buffer.from(role), transcript]), key, Buffer.from(String(msg.sig || ''), 'base64'))) {
    throw new Error('identity check failed');
  }
  const id = idOf(canonical);
  return { id, name: cleanName(msg.name, id.slice(0, 6)) };
}

function broadcastAddresses() {
  const out = new Set(['255.255.255.255']);
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const mask = a.netmask.split('.').map(Number);
      out.add(a.address.split('.').map((n, i) => (Number(n) & mask[i]) | (~mask[i] & 255)).join('.'));
    }
  }
  return [...out];
}

// Terminate a socket whose other end silently vanished (sleep, Wi-Fi loss).
function keepAlive(ws) {
  let missed = 0;
  ws.on('pong', () => { missed = 0; });
  const timer = setInterval(() => {
    if (missed >= 2) { ws.terminate(); return; }
    missed++;
    try { ws.ping(); } catch {}
  }, PING_MS);
  ws.on('close', () => clearInterval(timer));
}

// Peer ids given to the rest of the app: "near-in:<device>" (it plays here) and
// "near-out:<device>" (we play there).
class Nearby extends EventEmitter {
  constructor({ dir, store, name, udpPort = NEARBY_PORT, tcpPort = NEARBY_PORT, targets = null }) {
    super();
    this.identity = loadIdentity(dir);
    this.store = store;
    this.name = name;
    this.udpPort = udpPort;
    this.tcpPort = tcpPort;
    this.targets = targets; // tests: [{address, port}] instead of broadcasting
    const saved = store.read('nearby', null) || {};
    this.visible = saved.visible !== false;
    this.known = new Map(Object.entries(saved.devices || {})); // id -> {name, address, port, trusted, auto}
    this.seen = new Map();      // id -> {name, address, port, at}
    this.outgoing = new Map();  // id -> link
    this.incoming = new Map();  // id -> link
    this.requests = new Map();  // request id -> link waiting for the person here
    this.notes = new Map();     // id -> last outcome worth showing
    this.paused = new Set();    // do not auto-reconnect until asked or restarted
    this.nextTry = new Map();
    this.pending = 0;
    this.counter = 0;
    this.lastList = '';
  }

  // ---------------------------------------------------------------- lifecycle

  async start() {
    await this._listen(this.tcpPort).catch((err) => {
      if (err.code !== 'EADDRINUSE' && err.code !== 'EACCES') throw err;
      return this._listen(0);
    });
    this.port = this.wss.address().port;
    await this._openUdp().catch((err) => this.emit('log', `nearby discovery is off: ${err.message}`));
    this.timer = setInterval(() => this._tick(), BEACON_MS);
    this._tick();
    this.emit('log', `nearby: ready on port ${this.port}`);
  }

  _listen(port) {
    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({
        host: '0.0.0.0', port, maxPayload: 256 * 1024,
        // Browsers always send Origin; no web page has any business here.
        verifyClient: ({ req }) => this.visible && !req.headers.origin,
      });
      wss.once('error', reject);
      wss.once('listening', () => {
        wss.off('error', reject);
        wss.on('error', (err) => this.emit('log', `nearby server error: ${err.message}`));
        wss.on('connection', (ws, req) => this._onConnection(ws, req));
        this.wss = wss;
        resolve();
      });
    });
  }

  _openUdp() {
    return new Promise((resolve, reject) => {
      const udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      udp.once('error', (err) => { try { udp.close(); } catch {} reject(err); });
      udp.bind(this.udpPort, () => {
        udp.removeAllListeners('error');
        udp.on('error', (err) => this.emit('log', `nearby discovery error: ${err.message}`));
        udp.setBroadcast(true);
        udp.on('message', (data, from) => this._onBeacon(data, from));
        this.udp = udp;
        resolve();
      });
    });
  }

  stop() {
    clearInterval(this.timer);
    if (this.visible) this._beacon({ bye: true });
    for (const link of [...this.outgoing.values(), ...this.incoming.values()]) this._end(link, 'stopped');
    for (const link of [...this.requests.values()]) this._end(link, 'stopped');
    if (this.wss) this.wss.close();
    const udp = this.udp;
    this.udp = null;
    if (udp) setTimeout(() => { try { udp.close(); } catch {} }, 100).unref();
  }

  // ---------------------------------------------------------------- discovery

  _beacon(extra = {}, to = null) {
    if (!this.udp) return;
    const data = Buffer.from(JSON.stringify({ sb: NEARBY_PROTOCOL, id: this.identity.id, name: this.name, port: this.port, ...extra }));
    const targets = to ? [to] : this.targets || broadcastAddresses().map((address) => ({ address, port: this.udpPort }));
    // Interfaces without a route fail here; the others still go out.
    for (const t of targets) this.udp.send(data, t.port, t.address, () => {});
  }

  _onBeacon(data, from) {
    if (data.length > 1024) return;
    const b = parseJson(data);
    if (!b || b.sb !== NEARBY_PROTOCOL || typeof b.id !== 'string' || !/^[0-9a-f]{32}$/.test(b.id) || b.id === this.identity.id) return;
    if (b.bye) { this.seen.delete(b.id); this._changed(); return; }
    if (!Number.isInteger(b.port) || b.port < 1 || b.port > 65535) return;
    const isNew = !this.seen.has(b.id);
    if (isNew && this.seen.size >= MAX_DEVICES) return;
    this.seen.set(b.id, { name: cleanName(b.name, b.id.slice(0, 6)), address: from.address, port: b.port, at: Date.now() });
    if (isNew) {
      this.nextTry.delete(b.id);
      // Answer directly, so a PC that just opened sees us at once.
      if (this.visible && !this.targets) this._beacon({}, { address: from.address, port: this.udpPort });
      this._autoConnect();
    }
    this._changed();
  }

  _tick() {
    const now = Date.now();
    for (const [id, d] of this.seen) if (now - d.at > SEEN_FOR_MS) this.seen.delete(id);
    if (this.visible) this._beacon();
    this._autoConnect();
    this._changed();
  }

  _autoConnect() {
    const now = Date.now();
    for (const [id, k] of this.known) {
      if (!k.auto || this.paused.has(id) || this.outgoing.has(id) || (this.nextTry.get(id) || 0) > now) continue;
      // Not announced (some routers drop broadcasts): try the last known address, less often.
      this.nextTry.set(id, now + (this.seen.has(id) ? 4000 : 20000));
      this._connect(id, false);
    }
  }

  devices() {
    const ids = new Set([...this.seen.keys(), ...this.known.keys(), ...this.outgoing.keys(), ...this.incoming.keys()]);
    return [...ids].map((id) => {
      const s = this.seen.get(id), k = this.known.get(id), out = this.outgoing.get(id), inn = this.incoming.get(id);
      return {
        id,
        name: s?.name || out?.name || inn?.name || k?.name || id.slice(0, 6),
        address: s?.address || k?.address || '',
        online: !!(s || inn || (out && out.accepted)),
        trusted: !!k?.trusted,
        auto: !!k?.auto,
        canAuto: !!k?.canAuto, // it always allows us, so reconnecting needs no question
        sending: out ? (out.accepted ? 'on' : out.manual || out.code ? 'asking' : '') : '',
        receiving: !!inn,
        code: out && !out.accepted ? out.code || '' : '',
        note: this.notes.get(id) || '',
      };
    }).sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
  }

  snapshot() {
    return {
      visible: this.visible,
      devices: this.devices(),
      requests: [...this.requests.values()].map((r) => ({ requestId: r.requestId, name: r.name, remote: r.remote, code: r.code })),
    };
  }

  _changed() {
    const snap = this.snapshot();
    const text = JSON.stringify(snap);
    if (text === this.lastList) return;
    this.lastList = text;
    this.emit('changed', snap);
  }

  _remember(id, patch) {
    this.known.set(id, { trusted: false, auto: false, ...this.known.get(id), ...patch });
    this._save();
  }

  _save() { this.store.write('nearby', { visible: this.visible, devices: Object.fromEntries(this.known) }); }

  // ---------------------------------------------------------------- actions from the UI

  setName(name) { this.name = cleanName(name, os.hostname()); }

  setVisible(on) {
    this.visible = !!on;
    if (this.visible) this._beacon(); else this._beacon({ bye: true });
    this._save();
    this._changed();
  }

  connect(id) {
    const link = this.outgoing.get(id);
    if (link && (link.accepted || link.manual)) return;
    if (link) this._end(link, 'replaced');
    this.paused.delete(id);
    this.notes.delete(id);
    this._connect(id, true);
  }

  // The person here stopped it: neither side should bring it back by itself.
  disconnect(id, direction) {
    const link = (direction === 'in' ? this.incoming : this.outgoing).get(id);
    if (direction !== 'in') this.paused.add(id);
    if (link) this._end(link, 'stopped by the other PC', true);
    this._changed();
  }

  setAuto(id, on) {
    if (!this.known.has(id)) return;
    this._remember(id, { auto: !!on });
    if (on) this.paused.delete(id);
    this._changed();
  }

  forget(id) {
    this.disconnect(id, 'in');
    this.disconnect(id, 'out');
    this.known.delete(id);
    this.notes.delete(id);
    this._save();
    this._changed();
  }

  answer(requestId, decision) {
    const link = this.requests.get(requestId);
    if (!link) return;
    if (decision === 'always') { this._remember(link.id, { trusted: true, name: link.name, address: link.remote }); this._accept(link, true); }
    else if (decision === 'once') this._accept(link, false);
    else this._decline(link, 'declined');
  }

  send(peerId, msg) {
    const [kind, id] = peerId.split(':');
    const link = (kind === 'near-in' ? this.incoming : this.outgoing).get(id);
    return link && link.accepted ? link.channel.send({ t: 'sig', msg }) : false;
  }

  _end(link, reason, final = false) {
    try { link.channel?.send({ t: 'bye', final, reason }); } catch {}
    try { link.ws.close(1000, reason); } catch {}
    // Do not wait for the close handshake: the other side may be gone.
    link.closed(final ? 'stopped here' : reason);
    const t = setTimeout(() => link.ws.terminate(), 1500);
    t.unref();
  }

  // ---------------------------------------------------------------- receiving side

  _onConnection(ws, req) {
    const remote = describeRemote(req);
    ws.on('error', () => {});
    if (this.pending >= MAX_PENDING) { ws.close(1013, 'busy'); return; }
    this.pending++;
    const eph = newEphemeral();
    const link = { ws, remote, channel: null, accepted: false, id: null, name: remote, code: '' };
    let step = 0, commit, session, transcript, settled = false, done = false;
    const settle = () => { if (!settled) { settled = true; this.pending--; } };
    link.settle = settle;
    link.timer = setTimeout(() => ws.terminate(), HANDSHAKE_MS);

    link.closed = (reason) => {
      if (done) return;
      done = true;
      settle();
      clearTimeout(link.timer);
      if (link.requestId) this.requests.delete(link.requestId);
      if (link.accepted && this.incoming.get(link.id) === link) {
        this.incoming.delete(link.id);
        this.emit('log', `${link.name} stopped playing here (${reason})`);
        this.emit('peer-left', { id: `near-in:${link.id}`, reason });
      }
      this._changed();
    };

    ws.on('message', (data) => {
      if (done) return;
      try {
        const packet = parseJson(data);
        if (step === 0) {
          if (!packet || packet.t !== 'near1' || packet.v !== NEARBY_PROTOCOL) throw new Error('unexpected protocol');
          commit = bytes(packet.commit, 32);
          step = 1;
          ws.send(JSON.stringify({ t: 'near2', eph: b64(eph.raw), nonce: b64(eph.nonce) }));
          return;
        }
        if (step === 1) {
          if (!packet || packet.t !== 'near3') throw new Error('bad handshake');
          const ephI = bytes(packet.eph, 32), nonceI = bytes(packet.nonce, 32);
          if (!crypto.timingSafeEqual(sha256(ephI, nonceI), commit)) throw new Error('commitment mismatch');
          transcript = transcriptOf(commit, eph.raw, eph.nonce, ephI, nonceI);
          session = deriveSession(eph, ephI, transcript);
          link.channel = new Channel(ws, session.r2i, session.i2r);
          link.code = session.code;
          step = 2;
          return;
        }
        const inner = link.channel.open(packet);
        if (step === 2) {
          Object.assign(link, verifyIdentity(inner, 'I', transcript));
          if (link.id === this.identity.id) throw new Error('that is this PC');
          step = 3;
          link.channel.send(identityMessage(this.identity, 'R', transcript, this.name));
          clearTimeout(link.timer);
          keepAlive(ws);
          this._decide(link);
          return;
        }
        if (inner.t === 'bye') { link.closed(String(inner.reason || 'disconnected').slice(0, 80)); ws.close(1000); }
        else if (inner.t === 'sig' && link.accepted) this.emit('message', { id: `near-in:${link.id}`, msg: inner.msg });
      } catch (err) {
        this.emit('log', `nearby request from ${remote} dropped: ${err.message}`);
        link.closed(err.message);
        ws.close(4002, 'protocol error');
      }
    });
    ws.on('close', () => link.closed('connection lost'));
  }

  _decide(link) {
    if (this.known.get(link.id)?.trusted) { this._accept(link, true); return; }
    // A repeated request from the same device replaces its earlier question.
    for (const r of [...this.requests.values()]) if (r.id === link.id) this._end(r, 'replaced');
    if (this.requests.size >= MAX_REQUESTS) { this._decline(link, 'busy'); return; }
    link.requestId = `r${++this.counter}`;
    this.requests.set(link.requestId, link);
    link.timer = setTimeout(() => this._decline(link, 'no answer'), APPROVAL_MS);
    this.emit('log', `${link.name} (${link.remote}) asks to play its audio here`);
    this.emit('request', { requestId: link.requestId, name: link.name, remote: link.remote, code: link.code });
    this._changed();
  }

  _accept(link, remembered) {
    clearTimeout(link.timer);
    if (link.requestId) this.requests.delete(link.requestId);
    link.settle();
    const old = this.incoming.get(link.id);
    if (old) this._end(old, 'replaced');
    link.accepted = true;
    this.incoming.set(link.id, link);
    this.emit('log', `${link.name} (${link.remote}) may play here${remembered ? '' : ' this time'}`);
    this.emit('peer-joined', { id: `near-in:${link.id}`, name: link.name, remote: link.remote });
    link.channel.send({ t: 'accepted', remembered });
    this._changed();
  }

  _decline(link, why) {
    link.channel.send({ t: 'declined', why });
    link.ws.close(1000, why);
    link.closed(why);
  }

  // ---------------------------------------------------------------- sending side

  _connect(id, manual) {
    const at = this.seen.get(id) || this.known.get(id);
    if (!at || !at.address || !at.port) { this.notes.set(id, 'not found on this network'); this._changed(); return; }
    const { address, port } = at;
    const ws = new WebSocket(`ws://${address}:${port}`, { handshakeTimeout: 6000, maxPayload: 256 * 1024 });
    const eph = newEphemeral();
    const commit = sha256(eph.raw, eph.nonce);
    const link = { ws, id, name: at.name, manual, channel: null, accepted: false, code: '' };
    let step = 0, transcript, done = false;
    this.outgoing.set(id, link);
    link.timer = setTimeout(() => ws.terminate(), HANDSHAKE_MS);

    link.closed = (reason, note = null) => {
      if (done) return;
      done = true;
      clearTimeout(link.timer);
      if (this.outgoing.get(id) === link) this.outgoing.delete(id);
      if (note) this.notes.set(id, note);
      else if (manual && !link.accepted && reason === 'connection lost') this.notes.set(id, 'could not reach it');
      if (link.accepted) {
        this.emit('log', `stopped sending to ${link.name} (${reason})`);
        this.emit('peer-left', { id: `near-out:${id}`, reason });
      }
      this._changed();
    };

    ws.on('open', () => ws.send(JSON.stringify({ t: 'near1', v: NEARBY_PROTOCOL, commit: b64(commit) })));
    ws.on('message', (data) => {
      if (done) return;
      try {
        const packet = parseJson(data);
        if (step === 0) {
          if (!packet || packet.t !== 'near2') throw new Error('unexpected protocol');
          const ephR = bytes(packet.eph, 32), nonceR = bytes(packet.nonce, 32);
          transcript = transcriptOf(commit, ephR, nonceR, eph.raw, eph.nonce);
          const session = deriveSession(eph, ephR, transcript);
          link.channel = new Channel(ws, session.i2r, session.r2i);
          link.pendingCode = session.code;
          ws.send(JSON.stringify({ t: 'near3', eph: b64(eph.raw), nonce: b64(eph.nonce) }));
          link.channel.send(identityMessage(this.identity, 'I', transcript, this.name));
          step = 1;
          return;
        }
        const inner = link.channel.open(packet);
        if (step === 1) {
          const who = verifyIdentity(inner, 'R', transcript);
          if (who.id !== id) throw new Error('a different device answered');
          link.name = who.name;
          link.code = link.pendingCode;
          step = 2;
          clearTimeout(link.timer);
          link.timer = setTimeout(() => ws.terminate(), APPROVAL_MS + 5000);
          keepAlive(ws);
          this._changed();
          return;
        }
        if (inner.t === 'accepted' && !link.accepted) {
          clearTimeout(link.timer);
          link.accepted = true;
          this.notes.delete(id);
          // Only a device that remembers us can be reconnected without asking again.
          const patch = { name: link.name, address, port };
          patch.canAuto = !!inner.remembered;
          if (!inner.remembered) patch.auto = false;
          else if (manual && !this.known.get(id)?.canAuto) patch.auto = true;
          if (inner.remembered || this.known.has(id)) this._remember(id, patch);
          this.emit('log', `sending to ${link.name} (${address})`);
          this.emit('peer-joined', { id: `near-out:${id}`, name: link.name, remote: address });
          this._changed();
        } else if (inner.t === 'declined') {
          this.paused.add(id);
          const why = String(inner.why || 'declined').slice(0, 40);
          this.emit('log', `${link.name}: ${why}`);
          link.closed(why, why);
          ws.close(1000);
        } else if (inner.t === 'bye') {
          if (inner.final) this.paused.add(id);
          const reason = String(inner.reason || 'disconnected').slice(0, 80);
          link.closed(reason, inner.final ? reason : null);
          ws.close(1000);
        } else if (inner.t === 'sig' && link.accepted) {
          this.emit('message', { id: `near-out:${id}`, msg: inner.msg });
        }
      } catch (err) {
        if (manual) this.emit('log', `could not connect to ${link.name}: ${err.message}`);
        link.closed(err.message, err.message);
        ws.close(4002, 'protocol error');
      }
    });
    ws.on('error', () => {}); // 'close' follows
    ws.on('close', () => link.closed('connection lost'));
    this._changed();
  }
}

module.exports = { Nearby, NEARBY_PORT };
