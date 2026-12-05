# Televo Protocol 1.0

The end-to-end encryption of Televo's Secret Chats, Secret Groups and files.

Status (5 December 2026): specified, implemented as a library with tests (src/lib/protocol), connected to Secret Chats for reading, server key directory live (scripts/sql/096 and 097), devices publish their keys from iOS build 111 and Android build 109. Messages still use version 0 until 1.0 is switched on in an app update. See section 20.

Televo Protocol is not new cryptography. It is built from published, reviewed designs: PQXDH and the Double Ratchet (Signal) for conversations, a post-quantum ratchet step in the style of Apple's PQ3, Sender Keys (Signal, WhatsApp) for groups, and standard primitives (X25519, Ed25519, ML-KEM-768, HKDF-SHA-256, XChaCha20-Poly1305). Where it departs from those designs it says so, and why. Those departures are what an independent audit should look at first.

| Part | Sections |
|---|---|
| Overview | 1 to 3 |
| One-to-one sessions | 4 to 12 |
| Devices | 13 |
| Secret Groups | 14 |
| Files, photos and voice | 15 |
| Notifications | 16 |
| Server | 17 |
| What the server sees | 18 |
| Testing and audit | 19 |
| Rollout | 20 |

## 1. What 1.0 changes

Version 0 (src/lib/e2e.ts, Secret Chats today) creates one random 32-byte session key per Secret Chat, wraps it to each participant with X25519 + ML-KEM-768, and encrypts every message with that same key using XSalsa20-Poly1305. The server never sees the key. But one key protects the whole chat for its whole life: anyone who obtains it, for example from a stolen unlocked phone or a backup, can read every past and future message.

| Property | Version 0 | Televo Protocol 1.0 |
|---|---|---|
| Server cannot read messages | yes | yes |
| Post-quantum key agreement | at chat creation | at chat creation, and again at a ratchet step after 50 messages or 24 hours |
| Forward secrecy (a leaked key does not expose earlier messages) | no | yes, per message |
| Post-compromise security (the chat heals after a leak) | no | yes, after one round trip |
| Message length hidden from the server | no | size buckets (section 7.4) |
| Message bound to its chat | no | yes (section 5) |
| Start a chat while the other person is offline | yes | yes, through prekeys |
| Several devices per account, including Televo Web | no | yes (section 13) |
| Secret Groups | no | yes, sender keys (section 14) |
| A key per file | no (session key) | yes (section 15) |

## 2. Goals and non-goals

Goals:

- Confidentiality and integrity of message content against the server, the network and anyone who later steals a key.
- Resistance to "harvest now, decrypt later": recording today's traffic must not let a future quantum computer read it.
- Deniability on par with Signal: message authentication uses shared keys, not signatures.
- Works with Televo's existing account, push and Realtime infrastructure.

Non-goals for 1.0:

- Hiding who talks to whom, and when, from the server (sealed sender, planned).
- Post-compromise security for groups beyond key rotation (MLS, planned; section 14.5).
- Protection against a compromised phone while it is compromised.

## 3. Primitives

Domain-separation strings keep the prefix `TelevoProtocol_v1_` from the first draft of the two-party part; they are part of the wire format and do not change with the document's version.

| Purpose | Primitive | Implementation |
|---|---|---|
| Diffie-Hellman | X25519 | tweetnacl (`nacl.scalarMult`, `nacl.box.keyPair`) |
| Identity signatures (prekeys only) | Ed25519 | tweetnacl (`nacl.sign`) |
| Post-quantum KEM | ML-KEM-768 (FIPS 203) | CryptoKit on iOS 26+ via expo-televo-crypto; crystals-kyber-js elsewhere |
| KDF | HKDF-SHA-256 (RFC 5869) | @noble/hashes (new dependency) |
| Chain KDF | HMAC-SHA-256 | @noble/hashes |
| Message encryption | XChaCha20-Poly1305 with associated data | @noble/ciphers (new dependency) |
| Fingerprints | SHA-512 | @noble/hashes |

@noble/hashes and @noble/ciphers are small, dependency-free, audited (Cure53) and run unchanged on iOS, Android and the web. XSalsa20-Poly1305 (v0) has no associated data, which the Double Ratchet needs to bind the header to the ciphertext; XChaCha20-Poly1305 is the same cipher family with that input.

Every message key is used for exactly one message, so the 24-byte nonce is derived from the key material rather than random (section 7.3).

## 4. Keys

Each device holds the account identity (shared by all of the account's devices, section 13) and its own prekeys:

| Key | Type | Lifetime | Published |
|---|---|---|---|
| Identity key IK | X25519 key pair | the account's lifetime on this device | yes |
| Identity signing key IKsig | Ed25519 key pair | same as IK | yes |
| Signed prekey SPK | X25519 key pair, signed by IKsig together with its id and the device id | rotated every 7 days; the previous one is kept 14 more days | yes, with signature |
| One-time prekeys OPK | X25519 key pairs | single use | a batch of 100, refilled below 20 |
| Last-resort PQ prekey PQSPK | ML-KEM-768 key pair, signed by IKsig together with its id, its one-time flag and the device id | rotated every 7 days | yes, with signature |
| One-time PQ prekeys PQOPK | ML-KEM-768 key pairs, signed the same way | single use | a batch of 50, refilled below 10 |

Version 0 had no signing key. 1.0 adds IKsig because prekeys must be signed and X25519 keys cannot sign. IKsig also signs IK ("TelevoProtocol_v1_IK" ‖ IK), so the server cannot pair someone's signing key with a different X25519 identity, and the safety number covers both keys. Converting one key between the two curves, as Signal's XEdDSA does, is avoided to stay with plain tweetnacl.

Private keys live only on the device. The identity key pair stays where version 0 keeps it (Keychain / Keystore); the prekeys, which are too large for the Keychain one by one, live in a file encrypted with XChaCha20-Poly1305 under a random 32-byte vault key kept in the Keychain / Keystore with device-only access (src/lib/protocolKeys.ts). The existing version 0 X25519 key becomes IK, so a person's safety number does not change when they upgrade.

### 4.1 On the server

See section 17.

## 5. Starting a chat: PQXDH

Follows Signal's PQXDH specification (revision 3) with Televo's own info string.

Alice wants to write to Bob, who may be offline.

1. Alice calls `claim_prekey_bundles(bob)` and receives, for each of Bob's devices: the device id, IKb, IKsig_b with IKb's signature, SPKb with its signature, one PQ prekey PQPKb with its signature (a one-time one if available, otherwise the last-resort one) and, if available, one OPKb.
2. Alice verifies every signature with IKsig_b, including that IKsig_b signed IKb and that each prekey's signature covers this device id. If any fails, she stops.
3. Alice generates an ephemeral X25519 key pair EKa and computes:
   - DH1 = DH(IKa, SPKb)
   - DH2 = DH(EKa, IKb)
   - DH3 = DH(EKa, SPKb)
   - DH4 = DH(EKa, OPKb), only if an OPK was returned
   - (CT, SS) = ML-KEM-768.Encaps(PQPKb)
4. SK = HKDF-SHA-256(ikm = F ‖ DH1 ‖ DH2 ‖ DH3 [‖ DH4] ‖ SS, salt = 32 zero bytes, info = "TelevoProtocol_v1_PQXDH_X25519_SHA-256_ML-KEM-768", length = 32), where F is 32 bytes of 0xFF.
5. AD = "TelevoProtocol_v1" ‖ IKa ‖ IKb ‖ conversation id (UTF-8). The conversation id binds the session to one chat, so the server cannot move a handshake or a message into another chat between the same two people.
6. Alice deletes EKa's private key and every DH output, and starts the Double Ratchet with SK as the root key and SPKb as Bob's first ratchet key.
7. Her first message carries an initial header: IKa, EKa, CT, the ids of SPKb, PQPKb and OPKb.

Bob accepts a first message only if IKa is the identity key his device already knows for Alice (the one verified or first seen on his device, else her profile's), so whoever runs the server cannot open a session in Alice's name. He remembers every first message he accepted (a hash of IKa, EKa and CT) and refuses it a second time; without that, a replay of a first message that used no one-time prekey would open a second session.

Bob repeats the computation with his private keys, deletes the one-time private keys that were used, and starts his side of the ratchet. If Bob can no longer find a referenced prekey (deleted, or the message was replayed), he rejects the message.

## 6. Double Ratchet

Follows "The Double Ratchet Algorithm" (Signal, revision 4) with these choices:

- KDF_RK(rk, dh_out) = HKDF-SHA-256(ikm = dh_out, salt = rk, info = "TelevoProtocol_v1_Ratchet", length = 64), split into the new root key and a chain key.
- KDF_CK(ck): message key = HMAC-SHA-256(ck, 0x01), next chain key = HMAC-SHA-256(ck, 0x02).
- Header: { dh: sender's current ratchet public key, pn: length of the previous sending chain, n: message number }.
- Skipped message keys: kept for messages that arrive out of order, up to 1000 per chat and for at most 30 days, then deleted.
- A message is accepted at most once: once its key is used it is deleted, so a replay fails to decrypt.

## 7. Post-quantum ratchet step

PQXDH protects the start of a chat against a future quantum computer, but a plain Double Ratchet step is X25519 only. 1.0 mixes a fresh ML-KEM-768 secret into the root key from time to time. The step rides on an existing Double Ratchet step instead of happening at an arbitrary message, because the two sides hold the same root key only at those points. This is the approach of Apple's PQ3; Signal's SPQR reaches the same goal differently.

### 7.1 Ratchet KEM keys

Each side keeps a current ML-KEM-768 key pair (RKEM). Its public key is announced in the `kem` header field of every message of the first sending chain after it was created. A key is identified by the first 8 bytes of SHA-256 of its public key, as hex (`kid`).

### 7.2 The step

A Double Ratchet step has two halves: the receiving half, when a message with a new ratchet public key arrives, and the sending half, when the receiver then creates its own new sending chain.

Sending half. When a new sending chain is created and the sender knows the peer's current RKEM public key, and 50 messages have been sent or 24 hours have passed since the last post-quantum step (or none has happened yet):

1. (CT, SS) = ML-KEM-768.Encaps(peer RKEM public key).
2. rk, cks = KDF_RK(rk, DH(DHs, DHr) ‖ SS) instead of KDF_RK(rk, DH(DHs, DHr)).
3. Every message of this chain carries `pq` = CT and `pqk` = the peer key's `kid`, so losing the first message of the chain does not matter.

Receiving half. When a message with a new ratchet public key carries `pq`, the receiver decapsulates it with the RKEM private key named by `pqk`, computes rk, ckr = KDF_RK(rk, DH(DHs, DHr) ‖ SS), deletes that RKEM private key, generates a new RKEM key pair and announces it in its next sending chain. A `pq` that names an unknown key makes the message fail to decrypt.

Because ML-KEM-768 ciphertexts and public keys are about 1.1 KB each, they appear only on the chains where a step happens, not on every message.

This combination is a design decision of Televo. It is one of the parts an independent audit must review first.

### 7.3 Message encryption

For each message key MK:

- (enc_key 32 bytes, nonce 24 bytes) = HKDF-SHA-256(ikm = MK, salt = 32 zero bytes, info = "TelevoProtocol_v1_Message", length = 56)
- ciphertext = XChaCha20-Poly1305(enc_key, nonce, plaintext, ad = AD ‖ encoded header)

The encoded header is the UTF-8 JSON array `[dh, pn, n, kem, pq, pqk]`, with `null` for an absent field, built in that fixed order on both sides.

### 7.4 Hiding message length

Before encryption the plaintext is padded (ISO/IEC 7816-4: a 0x80 byte, then zeros) up to 64, 128, 256, 512 or 1024 bytes, and beyond that to the next multiple of 1024. The server then learns only a size bucket, not whether a message is "ok" or a long letter. A plaintext whose padding is malformed is rejected like any other failed decryption.

The header is sent in the clear and authenticated by the AEAD. Hiding headers (the Double Ratchet's header-encryption variant) is left for later.

## 8. Message format (one device)

For one recipient device, a 1.0 message is:

```json
{
  "v": 1,
  "h": { "dh": "<base64>", "pn": 0, "n": 0, "kem": "<base64, optional>", "pq": "<base64, optional>", "pqk": "<hex, optional>" },
  "init": { "ik": "<base64>", "ek": "<base64>", "ct": "<base64>", "spk": 12, "pqpk": 7, "opk": 345 },
  "c": "<base64 ciphertext>"
}
```

`init` appears only on the first messages, until the sender has received a reply. A version 0 body (`{ciphertext, nonce}`) has no `v` field, which is how the two are told apart. `messages.body` holds one such message per recipient device (section 13.3). Files are described in section 15.

## 9. Message history on the device

With a ratchet, a message key exists only until the message is decrypted. Downloading an old message from the server again later cannot work. So the device stores each decrypted message locally, in the existing local message store, encrypted at rest under a key kept in the Keychain / Keystore. The server keeps only ciphertext, which it can delete after delivery or when the chat's disappearing timer expires.

Consequence: reinstalling the app loses Secret Chat history on that device, exactly as today. A new device of the same account joins through section 13; it reads messages sent after it joined.

## 10. Verifying the other person

The safety number is derived from both identity keys, as in version 0 (`computeSafetyNumber`), so it stays the same when someone upgrades. 1.0 adds a QR code to compare it by scanning. If a contact's identity key changes, Televo keeps warning before sending, as version 0 does.

## 11. What the server sees

See section 18.

## 12. Moving from version 0 to 1.0

1. Every client publishes its keys (section 4) once it supports 1.0 (iOS 111, Android 109 and later already do).
2. A new Secret Chat uses 1.0 if every device of the other person has published keys, otherwise version 0.
3. An existing version 0 chat upgrades automatically: the first time both sides have keys, the next message starts a PQXDH handshake inside the same conversation. Old version 0 messages stay readable with the old session key.
4. A conversation records its protocol version so neither side can be talked into falling back to version 0 once 1.0 has been used.

## 13. Devices

### 13.1 One identity, several devices

An account has one identity, IK and IKsig, on all of its devices, so it has one safety number. Each device has a number (1 for the first, then 2, 3 and so on, up to 5 devices) and its own prekeys. A prekey's signature covers the device number, so the server cannot present one device's key as another's, and it cannot add a device of its own: it would need IKsig to sign that device's prekeys, and IKsig exists only on the person's devices.

### 13.2 Linking a new device

The new device, for example Televo Web in a browser, shows a QR code holding fresh one-use X25519 and ML-KEM-768 public keys. An already signed-in device scans it. The camera is the trusted channel, so those keys are authentic. The scanning device:

1. asks the server for a new device number (`register_protocol_device`);
2. computes K = HKDF-SHA-256(DH(EK, QR X25519) ‖ ML-KEM-768.Encaps(QR ML-KEM), info "TelevoProtocol_1.0_DeviceLink");
3. seals {IK, IKsig, device number, account id} with XChaCha20-Poly1305 under K, with both QR keys as associated data;
4. sends the sealed box through the server.

Only the new device can open it. Both screens show the same six-digit code derived from the QR keys, so the person can see they are linking the device in their hand. After the hand-over both screens show a second code derived from the sealed box itself (`sealedLinkCode`); the new device uses the received keys only once the person confirms the codes match. Someone who saw the QR code and swapped in a box of their own would produce a different code. The new device then creates and publishes its own prekeys. Removing a device deletes its prekeys, so nobody can start a new session with it.

### 13.3 Sending to several devices

Sessions are per device pair. A message is encrypted once for every device of every recipient, and for the sender's own other devices, and stored as one row:

```json
{ "v": 1, "to": { "<account id>.<device id>": { "v": 1, "h": { … }, "c": "…" }, … } }
```

Each device reads only its own entry. When a device appears (a new `register_protocol_device` and published prekeys), senders open a session to it on their next message; it cannot read anything sent before.

## 14. Secret Groups

### 14.1 Sender keys

A Secret Group uses sender keys, the design Signal and WhatsApp use for groups. Every member device has, per group, its own sending chain: a 32-byte chain key and an Ed25519 key pair.

- Message key and next chain key: KDF_CK (section 6), one step per message.
- Encryption: XChaCha20-Poly1305 of the padded plaintext (section 7.4), key and nonce derived as in section 7.3, associated data = JSON ["TelevoProtocol_1.0_Group", group id, sender device address, key id, message number].
- Signature: Ed25519 over associated data ‖ ciphertext. The chain key is shared by the whole group, so without the signature any member could pretend to be another.

Message: `{ "v": 1, "g": group id, "k": key id, "n": number, "c": ciphertext, "s": signature }`.

### 14.2 Handing out sender keys

A device sends its sender key (key id, current message number, chain key, signing public key) to every other member device over the 1:1 sessions of part 2. Those are post-quantum, so the group is too. The sender of a sender key is the device the 1:1 session belongs to, never a field inside it.

### 14.3 Members joining and leaving

- Someone joins: every member sends them its sender key at its current position. The newcomer cannot compute earlier message keys, so it cannot read earlier messages.
- Someone leaves or is removed: every remaining member creates a new sender key and sends it to the others only. The person who left cannot read anything sent afterwards.
- A device is added to or removed from a member's account: the same as a join or a leave, for that device.

### 14.4 Rotation

A device replaces its own sender key after 1000 messages or 7 days, which bounds what one leaked chain key exposes.

### 14.5 Limits, and what comes later

Sender keys give forward secrecy per message (the chain only moves forward) but heal after a compromise only when the key is rotated. MLS (RFC 9420) heals faster in large groups. It is planned once an independently reviewed implementation exists for React Native; until then Televo uses the design that Signal and WhatsApp run at scale.

## 15. Files, photos and voice

Each file gets its own random 32-byte key. The file is encrypted with XChaCha20-Poly1305 (random 24-byte nonce, stored in front of the ciphertext) and uploaded. The message carries {key, SHA-256 of the encrypted file, size}, inside the end-to-end encrypted payload. The receiver checks the hash before decrypting, so the server can neither read a file nor swap it for another.

## 16. Notifications

The notification service extension cannot advance a ratchet without racing the app, so a push for a 1.0 message shows "New message" and the sender's name, never the text. The app decrypts when it opens. (Version 0 previews, which the extension can read with the static session key, go away with version 0.)

## 17. Server

The key directory (scripts/sql/096, 097) holds public keys only:

| Table | Contents |
|---|---|
| protocol_identity | IK, IKsig, IKsig's signature of IK, per account |
| protocol_devices | the account's device numbers |
| protocol_signed_prekeys | per device |
| protocol_pq_prekeys | per device, one-time and last-resort |
| protocol_one_time_prekeys | per device |

- Row-level security: an account writes and reads only its own rows; a key can only be published for a device number the account has.
- Size checks on every key and signature; at most 200 one-time, 120 post-quantum and 10 signed prekeys per device.
- `claim_prekey_bundles(person)` returns one bundle per device and deletes the one-time keys it hands out, in the same transaction. It refuses system accounts, blocked pairs and suspended callers, and allows 30 calls an hour per caller and 5 an hour per caller and person, because every call spends one-time keys.
- `register_protocol_device()` gives a signed-in account its next device number, up to 5 devices.

## 18. What the server sees

- Who is in a Secret Chat or Secret Group with whom, and when messages are sent (metadata).
- Each message's size bucket and its cleartext header: ratchet public keys, counters, KEM ciphertexts, group key ids.
- Public keys and prekeys, and how many devices an account has.

It never sees message text, files, private keys, chain keys or message keys, and it cannot add a device to someone's account.

## 19. Testing and audit

The library has tests for: a two-way conversation; post-quantum steps after a burst of messages and after a day; out-of-order, lost and replayed messages; changed headers and ciphertexts; forged bundles, swapped identity keys and device ids; missing prekeys; a message moved to another chat; size buckets; key storage, rotation and refill; device linking; delivery to several devices; groups (late messages, forged signatures, replays, joins and removals, rotation); file keys; and a 400-step random conversation with loss and reordering.

Before 1.0 is switched on for everyone:

1. Interoperability tests: iOS, Android and the web must produce identical bytes for fixed inputs.
2. An independent cryptographic audit, starting with the departures from published designs: the post-quantum ratchet step (section 7), the device link (section 13.2), and padding and chat binding.
3. This document published unchanged, with the audit report.

## 20. Rollout

| Step | State |
|---|---|
| Specification (this document) | done |
| Library with tests (src/lib/protocol) | done |
| Server key directory (096, 097) | live |
| Devices publish keys (iOS 111, Android 109) | live, no visible change |
| 1:1 Secret Chats on 1.0: reading on in iOS 112 and Android 110; sending behind a switch (src/lib/protocolChat.ts), verified end to end against the live server on 5 December 2026 | done |
| Linking Televo Web and other devices | after that |
| Secret Groups | after that |
| Audit, then on for everyone | before the switch is turned on |

The switch is turned on only after the current App Store review is approved, because it changes how Secret Chats work.

## References

- Signal, "The PQXDH Key Agreement Protocol", revision 3.
- Signal, "The Double Ratchet Algorithm", revision 4.
- Signal, "SPQR: the Sparse Post-Quantum Ratchet", 2025.
- NIST FIPS 203, Module-Lattice-Based Key-Encapsulation Mechanism.
- Signal, "Sender Keys" (as used by Signal and WhatsApp for groups).
- Apple, "iMessage with PQ3", 2024.
- RFC 9420, The Messaging Layer Security (MLS) Protocol.
- RFC 5869, HKDF. RFC 8439, ChaCha20 and Poly1305. draft-irtf-cfrg-xchacha, XChaCha20.
