// Imported first by app/_layout.tsx. tweetnacl looks for a random source
// once, when it is first loaded, and React Native has a global
// crypto.getRandomValues only after expo-crypto is loaded. Depending on
// import order, tweetnacl could load first and then refuse to make any key
// ("no PRNG"). Giving it expo-crypto's secure random source explicitly makes
// that impossible, whatever loads first.
import { getRandomValues } from "expo-crypto";
import nacl from "tweetnacl";

nacl.setPRNG((out: Uint8Array, n: number) => {
  const bytes = getRandomValues(new Uint8Array(n));
  for (let i = 0; i < n; i++) out[i] = bytes[i];
  bytes.fill(0);
});
