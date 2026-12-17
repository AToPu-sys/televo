import { phoneCandidates, storedPhone } from "../phone";
it("reads local numbers", () => {
  expect(phoneCandidates("90 123 45 67", "UZ")).toContain("+998901234567");
  expect(phoneCandidates("8 (912) 345-67-89", "RU")).toContain("+79123456789");
  expect(phoneCandidates("+1 415 555 2671", "UZ")).toContain("+14155552671");
  expect(phoneCandidates("998901234567", "UZ")).toContain("+998901234567");
  expect(phoneCandidates("00998901234567", "RU")).toContain("+998901234567");
  expect(phoneCandidates("612 34 56 78", "ES")).toContain("+34612345678");
  expect(storedPhone("+998 90 123-45-67")).toBe("+998901234567");
  expect(storedPhone("12345")).toBeNull();
});
