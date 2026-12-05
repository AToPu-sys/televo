import {
  consumePrekeys,
  ConversationCrypto,
  createIdentity,
  identityKeysOf,
  jsKem,
  maintainDeviceKeys,
  parseChatBody,
  type ConversationStore,
  type IdentityKeys,
  type KeyDirectory,
  type Participant,
  type PrekeyBundle,
  type RatchetState,
  type StoredDeviceKeys,
} from "..";
import { signIdentity } from "../pqxdh";
import { unb64 } from "../primitives";

jest.setTimeout(180_000);
const CHAT = "conv-0001";

/** The server's key directory, with the same consumption rules as 096-097. */
class FakeServer implements KeyDirectory {
  devices = new Map<string, Map<number, StoredDeviceKeys>>(); // account -> device -> published keys
  identities = new Map<string, IdentityKeys>();
  offerWrongIdentityFor: string | null = null;

  async deviceIds(accountId: string) {
    return [...(this.devices.get(accountId)?.keys() ?? [])];
  }

  async claimBundles(accountId: string): Promise<PrekeyBundle[]> {
    const out: PrekeyBundle[] = [];
    for (const [deviceId, keys] of this.devices.get(accountId) ?? []) {
      const ident = this.identities.get(accountId)!;
      const spk = keys.signedPrekeys[keys.signedPrekeys.length - 1];
      const pqIndex = keys.pqPrekeys.findIndex((k) => k.oneTime);
      const pq = pqIndex >= 0 ? keys.pqPrekeys.splice(pqIndex, 1)[0] : keys.pqPrekeys.find((k) => !k.oneTime)!;
      const opk = keys.oneTimePrekeys.shift();
      const wrong = this.offerWrongIdentityFor === accountId ? createIdentity() : null;
      out.push({
        deviceId,
        identityKey: wrong ? wrong.identity.publicKey : ident.identity.publicKey,
        signingKey: ident.signing.publicKey,
        identitySignature: signIdentity(ident),
        signedPrekey: { id: spk.id, publicKey: unb64(spk.publicKey), signature: unb64(spk.signature) },
        pqPrekey: { id: pq.id, publicKey: unb64(pq.publicKey), signature: unb64(pq.signature), oneTime: pq.oneTime },
        oneTimePrekey: opk ? { id: opk.id, publicKey: unb64(opk.publicKey) } : undefined,
      });
    }
    return out;
  }
}

class MemoryStore implements ConversationStore {
  sessions = new Map<string, RatchetState[]>();
  plaintexts = new Map<string, string>();
  initials = new Set<string>();
  constructor(public deviceKeys: StoredDeviceKeys) {}
  async getSessions(c: string, p: string) { return JSON.parse(JSON.stringify(this.sessions.get(`${c}|${p}`) ?? [])); }
  async putSessions(c: string, p: string, s: RatchetState[]) { this.sessions.set(`${c}|${p}`, JSON.parse(JSON.stringify(s))); }
  async deleteSessions(c: string, p: string) { this.sessions.delete(`${c}|${p}`); }
  async listSessions(c: string) { return [...this.sessions.keys()].filter((k) => k.startsWith(`${c}|`)).map((k) => k.slice(c.length + 1)); }
  async getPlaintext(id: string) { return this.plaintexts.get(id) ?? null; }
  async putPlaintext(id: string, _c: string, t: string) { this.plaintexts.set(id, t); }
  async hasInitial(id: string) { return this.initials.has(id); }
  async addInitial(id: string) { this.initials.add(id); }
  async getDeviceKeys() { return JSON.parse(JSON.stringify(this.deviceKeys)); }
  async consumePrekeys(used: { oneTimePrekeyId: number | null; pqPrekeyId: number }) { this.deviceKeys = consumePrekeys(this.deviceKeys, used); }
}

async function device(server: FakeServer, accountId: string, identity: IdentityKeys, deviceId: number) {
  server.identities.set(accountId, identity);
  const { store: keys } = await maintainDeviceKeys(null, identity.identity, { hasIdentity: false, oneTime: 0, pqOneTime: 0 }, jsKem, Date.now(), {
    deviceId,
    signing: identity.signing,
  });
  // The server gets the public halves (a copy, so claims consume server rows only).
  if (!server.devices.has(accountId)) server.devices.set(accountId, new Map());
  server.devices.get(accountId)!.set(deviceId, JSON.parse(JSON.stringify(keys)));
  const store = new MemoryStore(keys);
  const crypto = new ConversationCrypto({ accountId, deviceId, keys: identityKeysOf(keys, identity.identity) }, store, server, jsKem);
  return { crypto, store };
}

async function world() {
  const server = new FakeServer();
  const aliceId = createIdentity();
  const bobId = createIdentity();
  const alice = await device(server, "alice", aliceId, 1);
  const bob = await device(server, "bob", bobId, 1);
  const people: Participant[] = [
    { accountId: "alice", identityKey: aliceId.identity.publicKey },
    { accountId: "bob", identityKey: bobId.identity.publicKey },
  ];
  return { server, aliceId, bobId, alice, bob, people };
}

it("carries a conversation, each message decrypted once and readable again", async () => {
  const { alice, bob, people } = await world();
  const bodies: string[] = [];
  for (let i = 0; i < 4; i++) {
    const a = await alice.crypto.encrypt(CHAT, people, `alice ${i}`);
    bodies.push(a);
    expect(await bob.crypto.decrypt(CHAT, people, a)).toBe(`alice ${i}`);
    const b = await bob.crypto.encrypt(CHAT, people, `bob ${i}`);
    bodies.push(b);
    expect(await alice.crypto.decrypt(CHAT, people, b)).toBe(`bob ${i}`);
  }
  // Reading the whole chat again (a reopened screen) returns the same text,
  // including one's own messages, without touching any ratchet.
  for (const [i, body] of bodies.entries()) {
    const expected = i % 2 === 0 ? `alice ${i / 2}` : `bob ${(i - 1) / 2}`;
    expect(await alice.crypto.decrypt(CHAT, people, body)).toBe(expected);
    expect(await bob.crypto.decrypt(CHAT, people, body)).toBe(expected);
  }
});

it("survives both people writing first at the same time", async () => {
  const { alice, bob, people } = await world();
  const a1 = await alice.crypto.encrypt(CHAT, people, "hi bob");
  const b1 = await bob.crypto.encrypt(CHAT, people, "hi alice");
  expect(await bob.crypto.decrypt(CHAT, people, a1)).toBe("hi bob");
  expect(await alice.crypto.decrypt(CHAT, people, b1)).toBe("hi alice");
  // Both keep talking; nothing is lost in either direction.
  for (let i = 0; i < 3; i++) {
    const a = await alice.crypto.encrypt(CHAT, people, `a${i}`);
    const b = await bob.crypto.encrypt(CHAT, people, `b${i}`);
    expect(await bob.crypto.decrypt(CHAT, people, a)).toBe(`a${i}`);
    expect(await alice.crypto.decrypt(CHAT, people, b)).toBe(`b${i}`);
  }
});

it("reads messages out of order and when two screens read at once", async () => {
  const { alice, bob, people } = await world();
  const bodies: string[] = [];
  for (let i = 0; i < 5; i++) bodies.push(await alice.crypto.encrypt(CHAT, people, `m${i}`));
  const results = await Promise.all([4, 2, 0, 2, 3, 1, 4].map((i) => bob.crypto.decrypt(CHAT, people, bodies[i])));
  expect(results).toEqual(["m4", "m2", "m0", "m2", "m3", "m1", "m4"]);
});

it("reaches the sender's own other device, and a device added later reads what comes next", async () => {
  const { server, aliceId, alice, bob, people } = await world();
  const alice2 = await device(server, "alice", aliceId, 2);
  const before = await bob.crypto.encrypt(CHAT, people, "before");
  expect(await alice.crypto.decrypt(CHAT, people, before)).toBe("before");
  expect(await alice2.crypto.decrypt(CHAT, people, before)).toBe("before");

  const fromAlice = await alice.crypto.encrypt(CHAT, people, "sent from phone");
  expect(await alice2.crypto.decrypt(CHAT, people, fromAlice)).toBe("sent from phone");
  expect(await bob.crypto.decrypt(CHAT, people, fromAlice)).toBe("sent from phone");

  const bobId = server.identities.get("bob")!;
  const bob2 = await device(server, "bob", bobId, 2);
  expect(await bob2.crypto.decrypt(CHAT, people, before)).toBeNull(); // sent before it existed
  const after = await alice.crypto.encrypt(CHAT, people, "after");
  expect(await bob2.crypto.decrypt(CHAT, people, after)).toBe("after");
  expect(Object.keys(parseChatBody(after)!.to).sort()).toEqual(["alice.2", "bob.1", "bob.2"]);
});

it("refuses keys the server offers under someone else's identity", async () => {
  const { server, alice, people } = await world();
  server.offerWrongIdentityFor = "bob";
  await expect(alice.crypto.encrypt(CHAT, people, "hi")).rejects.toThrow(/do not match/);
});

it("refuses a first message in someone's name from a different identity", async () => {
  const { server, bob, people } = await world();
  // Someone with the server's help writes to Bob as "alice", with their own identity.
  const directForge = new ConversationCrypto(
    { accountId: "alice", deviceId: 1, keys: createIdentity() },
    new MemoryStore(bob.store.deviceKeys),
    server,
    jsKem
  );
  const forged = await directForge.encrypt(CHAT, [{ accountId: "bob", identityKey: server.identities.get("bob")!.identity.publicKey }], "trust me");
  await expect(bob.crypto.decrypt(CHAT, people, forged)).rejects.toThrow(/unexpected identity/);
});

it("continues after the other person reinstalls (new identity, new keys)", async () => {
  const { server, alice, bob, people } = await world();
  const first = await alice.crypto.encrypt(CHAT, people, "hello");
  await bob.crypto.decrypt(CHAT, people, first);

  const newBobId = createIdentity();
  const newBob = await device(server, "bob", newBobId, 1);
  const peopleAfter: Participant[] = [people[0], { accountId: "bob", identityKey: newBobId.identity.publicKey }];
  // Alice's device learns the new key (the app shows "security code changed") and drops the old session.
  await alice.store.deleteSessions(CHAT, "bob.1");
  const again = await alice.crypto.encrypt(CHAT, peopleAfter, "are you back?");
  expect(await newBob.crypto.decrypt(CHAT, peopleAfter, again)).toBe("are you back?");
});
