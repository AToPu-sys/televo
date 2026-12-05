import {
  acceptSession,
  bundleFor,
  createIdentity,
  createOneTimePrekeys,
  createPqPrekey,
  createSignedPrekey,
  decrypt,
  encrypt,
  jsKem,
  parseMessage,
  PQ_STEP_EVERY_MESSAGES,
  PQ_STEP_EVERY_MS,
  serializeMessage,
  startSession,
  verifyBundle,
  type IdentityKeys,
  type OneTimePrekey,
  type PqPrekey,
  type PrekeyLookup,
  type RatchetState,
  type SignedPrekey,
  type WireMessage,
} from "..";
import { hex, hkdfSha256, padPlaintext, unb64, unpadPlaintext, utf8 } from "../primitives";

jest.setTimeout(60_000);

const CHAT = "7f9c2c1e-5b6a-4f0e-9d7a-3c1b2a4e5f60";

type Party = { keys: IdentityKeys; spk: SignedPrekey; pqpk: PqPrekey; opks: OneTimePrekey[]; lookup: PrekeyLookup };

async function makeParty(): Promise<Party> {
  const keys = createIdentity();
  const spk = createSignedPrekey(keys, 1);
  const pqpk = await createPqPrekey(keys, jsKem, 1, true);
  const opks = createOneTimePrekeys(100, 3);
  const lookup: PrekeyLookup = {
    signedPrekey: (id) => (id === spk.id ? spk.keyPair : null),
    pqPrekey: (id) => (id === pqpk.id ? pqpk.keyPair : null),
    oneTimePrekey: (id) => opks.find((k) => k.id === id)?.keyPair ?? null,
  };
  return { keys, spk, pqpk, opks, lookup };
}

/** Alice and Bob with an open chat: Alice sent "hello", Bob read it. */
async function openChat(withOneTimePrekey = true) {
  const alice = await makeParty();
  const bob = await makeParty();
  const bundle = bundleFor(bob.keys, bob.spk, bob.pqpk, withOneTimePrekey ? bob.opks[0] : undefined);
  let a = await startSession(alice.keys, bundle, jsKem, CHAT);
  const first = encrypt(a, "hello");
  a = first.state;
  const accepted = await acceptSession(bob.keys, bob.lookup, first.message, jsKem, CHAT, alice.keys.identity.publicKey, new Set());
  expect(accepted.plaintext).toBe("hello");
  return { alice, bob, a, b: accepted.state, first: first.message };
}

const send = (s: RatchetState, text: string) => encrypt(s, text);
const recv = (s: RatchetState, m: WireMessage, now?: number) => decrypt(s, m, jsKem, now);

it("matches RFC 5869 test case 1 (HKDF-SHA-256)", () => {
  const ikm = new Uint8Array(22).fill(0x0b);
  const salt = Uint8Array.from({ length: 13 }, (_, i) => i);
  // The info string of test case 1 is the bytes f0..f9, which are not valid
  // UTF-8, so check the underlying library with the same inputs instead.
  const { hkdf } = jest.requireActual("@noble/hashes/hkdf");
  const { sha256 } = jest.requireActual("@noble/hashes/sha2");
  const info = Uint8Array.from({ length: 10 }, (_, i) => 0xf0 + i);
  expect(hex(hkdf(sha256, ikm, salt, info, 42))).toBe(
    "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865"
  );
  expect(hkdfSha256(ikm, salt, "x", 32)).toHaveLength(32);
});

it("lets two people talk in both directions", async () => {
  let { a, b } = await openChat();
  for (let round = 0; round < 5; round++) {
    const fromBob = send(b, `bob ${round}`);
    b = fromBob.state;
    const r1 = await recv(a, fromBob.message);
    a = r1.state;
    expect(r1.plaintext).toBe(`bob ${round}`);

    const fromAlice = send(a, `alice ${round}`);
    a = fromAlice.state;
    const r2 = await recv(b, fromAlice.message);
    b = r2.state;
    expect(r2.plaintext).toBe(`alice ${round}`);
  }
});

it("works without a one-time prekey (last-resort keys only)", async () => {
  await openChat(false);
});

it("sends the handshake until the first reply, then stops", async () => {
  let { a, b } = await openChat();
  const second = send(a, "still waiting");
  expect(second.message.init).toBeDefined();
  a = second.state;
  b = (await recv(b, second.message)).state;

  const reply = send(b, "got it");
  a = (await recv(a, reply.message)).state;
  expect(send(a, "now without handshake").message.init).toBeUndefined();
});

it("makes a post-quantum step on the first reply and announces fresh KEM keys", async () => {
  let { a, b, first } = await openChat();
  expect(first.h.kem).toBeDefined(); // Alice announces her ratchet KEM key
  expect(first.h.pq).toBeUndefined(); // she does not know Bob's yet

  const reply = send(b, "hi");
  expect(reply.message.h.pq).toBeDefined(); // Bob's first chain is a PQ step
  expect(reply.message.h.kem).toBeDefined(); // and announces his KEM key
  b = reply.state;
  const opened = await recv(a, reply.message);
  expect(opened.plaintext).toBe("hi");
  a = opened.state;

  // Alice used her KEM key once: it was replaced, and she announces the new one.
  const next = send(a, "and back");
  expect(next.message.h.kem).toBeDefined();
  expect(next.message.h.kem).not.toBe(first.h.kem);
  await recv(b, next.message);
});

it("repeats the post-quantum step after enough messages or time", async () => {
  let { a, b } = await openChat();
  let now = Date.now();
  // Bob's first chain makes the first step; deliver it.
  let m = send(b, "first");
  b = m.state;
  a = (await recv(a, m.message, now)).state;

  // A short exchange right after: no new step is due yet.
  m = send(a, "quick");
  a = m.state;
  b = (await recv(b, m.message, now)).state;
  m = send(b, "quick back");
  expect(m.message.h.pq).toBeUndefined();
  b = m.state;
  a = (await recv(a, m.message, now)).state;

  // Bob sends many messages in one chain, then a new chain must step again.
  for (let i = 0; i < PQ_STEP_EVERY_MESSAGES; i++) {
    m = send(b, `burst ${i}`);
    b = m.state;
    a = (await recv(a, m.message, now)).state;
  }
  m = send(a, "turn");
  a = m.state;
  b = (await recv(b, m.message, now)).state;
  m = send(b, "after the burst");
  expect(m.message.h.pq).toBeDefined();
  b = m.state;
  a = (await recv(a, m.message, now)).state;

  // And after a day, even with few messages.
  now += PQ_STEP_EVERY_MS + 1;
  m = send(a, "next day");
  a = m.state;
  b = (await recv(b, m.message, now)).state;
  m = send(b, "next day reply");
  expect(m.message.h.pq).toBeDefined();
  expect((await recv(a, m.message, now)).plaintext).toBe("next day reply");
});

it("decrypts messages that arrive out of order or after a gap", async () => {
  let { a, b } = await openChat();
  const msgs: WireMessage[] = [];
  for (let i = 0; i < 6; i++) {
    const m = send(b, `m${i}`);
    b = m.state;
    msgs.push(m.message);
  }
  for (const i of [3, 0, 5, 1]) {
    const r = await recv(a, msgs[i]);
    a = r.state;
    expect(r.plaintext).toBe(`m${i}`);
  }
  // m2 and m4 never arrive; the chat keeps working in both directions.
  const back = send(a, "still here");
  a = back.state;
  b = (await recv(b, back.message)).state;
  const late = await recv(a, msgs[4]);
  expect(late.plaintext).toBe("m4");
});

it("rejects a replayed message", async () => {
  let { a, b } = await openChat();
  const m = send(b, "once");
  a = (await recv(a, m.message)).state;
  await expect(recv(a, m.message)).rejects.toThrow();
});

it("rejects altered ciphertexts and headers without moving the ratchet", async () => {
  const { a, b } = await openChat();
  const m = send(b, "secret").message;

  const flipped = unb64(m.c);
  flipped[5] ^= 1;
  const badCipher: WireMessage = { ...m, c: Buffer.from(flipped).toString("base64") };
  await expect(recv(a, badCipher)).rejects.toThrow();

  const badHeader: WireMessage = { ...m, h: { ...m.h, pn: m.h.pn + 1 } };
  await expect(recv(a, badHeader)).rejects.toThrow();

  // The untouched message still opens with the same, unchanged state.
  expect((await recv(a, m)).plaintext).toBe("secret");
});

it("rejects bundles with a bad signature or a swapped identity key", async () => {
  const bob = await makeParty();
  const mallory = await makeParty();
  const good = bundleFor(bob.keys, bob.spk, bob.pqpk, bob.opks[0]);
  expect(() => verifyBundle(good)).not.toThrow();

  const swappedIdentity = { ...good, identityKey: mallory.keys.identity.publicKey };
  expect(() => verifyBundle(swappedIdentity)).toThrow();

  const swappedPrekey = { ...good, signedPrekey: { ...good.signedPrekey, publicKey: mallory.spk.keyPair.publicKey } };
  expect(() => verifyBundle(swappedPrekey)).toThrow();

  const fakeOneTime = { ...good, pqPrekey: { ...good.pqPrekey, oneTime: !good.pqPrekey.oneTime } };
  expect(() => verifyBundle(fakeOneTime)).toThrow();

  const alice = await makeParty();
  await expect(startSession(alice.keys, swappedIdentity, jsKem, CHAT)).rejects.toThrow();
});

it("rejects a first message that names a prekey the device no longer has", async () => {
  const alice = await makeParty();
  const bob = await makeParty();
  const a = await startSession(alice.keys, bundleFor(bob.keys, bob.spk, bob.pqpk, bob.opks[0]), jsKem, CHAT);
  const first = send(a, "hi").message;
  const forgetful: PrekeyLookup = { ...bob.lookup, oneTimePrekey: () => null };
  await expect(acceptSession(bob.keys, forgetful, first, jsKem, CHAT, alice.keys.identity.publicKey, new Set())).rejects.toThrow();
});

it("cannot be read by someone holding a different identity", async () => {
  const alice = await makeParty();
  const bob = await makeParty();
  const eve = await makeParty();
  const a = await startSession(alice.keys, bundleFor(bob.keys, bob.spk, bob.pqpk, bob.opks[0]), jsKem, CHAT);
  const first = send(a, "for bob only").message;
  const eveWithBobsPrekeys: PrekeyLookup = bob.lookup; // even with Bob's prekeys, not his identity key
  await expect(acceptSession(eve.keys, eveWithBobsPrekeys, first, jsKem, CHAT, alice.keys.identity.publicKey, new Set())).rejects.toThrow();
});

it("keeps state as plain JSON and tells v1 from v0 bodies", async () => {
  const { a } = await openChat();
  const restored = JSON.parse(JSON.stringify(a));
  expect(restored).toEqual(a);

  const m = send(a, "x").message;
  expect(parseMessage(serializeMessage(m))).toEqual(m);
  expect(parseMessage(JSON.stringify({ ciphertext: "abc", nonce: "def" }))).toBeNull();
  expect(parseMessage("not json")).toBeNull();
  expect(parseMessage(JSON.stringify({ v: 1, h: { dh: "x", n: -1, pn: 0 }, c: "y" }))).toBeNull();
});

it("survives a long random conversation with loss and reordering", async () => {
  let { a, b } = await openChat();
  let seed = 42;
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const inFlight = { toA: [] as { m: WireMessage; text: string }[], toB: [] as { m: WireMessage; text: string }[] };
  let delivered = 0;

  for (let step = 0; step < 400; step++) {
    const r = rand();
    if (r < 0.3) {
      const out = send(a, `a${step}`);
      a = out.state;
      inFlight.toB.push({ m: out.message, text: `a${step}` });
    } else if (r < 0.6) {
      const out = send(b, `b${step}`);
      b = out.state;
      inFlight.toA.push({ m: out.message, text: `b${step}` });
    } else {
      const queue = r < 0.8 ? inFlight.toA : inFlight.toB;
      if (!queue.length) continue;
      const pick = Math.floor(rand() * Math.min(queue.length, 4)); // mild reordering
      const [{ m, text }] = queue.splice(pick, 1);
      if (rand() < 0.05) continue; // lost
      const opened = await recv(queue === inFlight.toA ? a : b, m);
      expect(opened.plaintext).toBe(text);
      if (queue === inFlight.toA) a = opened.state;
      else b = opened.state;
      delivered += 1;
    }
  }
  expect(delivered).toBeGreaterThan(100);
});

it("rejects a first message moved into another chat by the server", async () => {
  const alice = await makeParty();
  const bob = await makeParty();
  const a = await startSession(alice.keys, bundleFor(bob.keys, bob.spk, bob.pqpk, bob.opks[0]), jsKem, CHAT);
  const first = send(a, "for this chat").message;
  await expect(acceptSession(bob.keys, bob.lookup, first, jsKem, "another-chat-id", alice.keys.identity.publicKey, new Set())).rejects.toThrow();
});

it("hides message length in size buckets", async () => {
  const { a } = await openChat();
  const short = unb64(send(a, "ok").message.c).length;
  const medium = unb64(send(a, "x".repeat(40)).message.c).length;
  const long = unb64(send(a, "y".repeat(300)).message.c).length;
  expect(short).toBe(medium); // both fit in the 64-byte bucket
  expect(long).toBeGreaterThan(short);
  for (const n of [0, 1, 63, 64, 127, 1023, 1024, 5000]) {
    const data = utf8("z".repeat(n));
    const padded = padPlaintext(data);
    expect(padded.length).toBeGreaterThan(n);
    expect(unpadPlaintext(padded)).toEqual(data);
  }
  expect(unpadPlaintext(new Uint8Array(64))).toBeNull();
});

it("refuses a first message from an identity other than the expected one", async () => {
  const alice = await makeParty();
  const bob = await makeParty();
  const mallory = await makeParty();
  // The server opens a session to Bob with Mallory's identity, claiming it is Alice's chat.
  const m = await startSession(mallory.keys, bundleFor(bob.keys, bob.spk, bob.pqpk, bob.opks[0]), jsKem, CHAT);
  const first = send(m, "I am Alice").message;
  await expect(
    acceptSession(bob.keys, bob.lookup, first, jsKem, CHAT, alice.keys.identity.publicKey, new Set())
  ).rejects.toThrow(/unexpected identity/);
});

it("refuses a replayed first message", async () => {
  const alice = await makeParty();
  const bob = await makeParty();
  const a = await startSession(alice.keys, bundleFor(bob.keys, bob.spk, bob.pqpk), jsKem, CHAT); // no one-time key
  const first = send(a, "hello").message;
  const seen = new Set<string>();
  const opened = await acceptSession(bob.keys, bob.lookup, first, jsKem, CHAT, alice.keys.identity.publicKey, seen);
  seen.add(opened.initialId);
  await expect(acceptSession(bob.keys, bob.lookup, first, jsKem, CHAT, alice.keys.identity.publicKey, seen)).rejects.toThrow(/already accepted/);
});

it("signs the signed prekey's id, so the server cannot renumber it", async () => {
  const bob = await makeParty();
  const good = bundleFor(bob.keys, bob.spk, bob.pqpk);
  expect(() => verifyBundle({ ...good, signedPrekey: { ...good.signedPrekey, id: good.signedPrekey.id + 1 } })).toThrow();
});
