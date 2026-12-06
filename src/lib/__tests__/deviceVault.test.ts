const mockStore = new Map<string, string>();
jest.mock("expo-secure-store", () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 0,
  getItemAsync: async (k: string) => mockStore.get(k) ?? null,
  setItemAsync: async (k: string, v: string) => void mockStore.set(k, v),
}));

import { openText, sealText } from "../deviceVault";

it("seals text so it opens only with this device's key", async () => {
  const row = JSON.stringify({ id: "m1", body: "meet me at 7" });
  const sealed = await sealText(row);
  expect(sealed.startsWith("tv1:")).toBe(true);
  expect(sealed).not.toContain("meet me");
  expect(await openText(sealed)).toBe(row);
  expect(await sealText(row)).not.toBe(sealed); // a fresh nonce every time
});

it("reads rows written before sealing existed", async () => {
  expect(await openText('{"id":"old"}')).toBe('{"id":"old"}');
});

it("refuses a changed sealed value", async () => {
  const sealed = await sealText("secret");
  const bytes = Buffer.from(sealed.slice(4), "base64");
  bytes[30] ^= 1;
  await expect(openText("tv1:" + bytes.toString("base64"))).rejects.toThrow();
});
