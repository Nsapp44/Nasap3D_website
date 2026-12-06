import { describe, it, expect } from "vitest";
import { formatPhone } from "../src/lib/formatPhone";
describe("formatPhone", () => {
  it("espace les numeros", () => {
    expect(formatPhone("+33661234567")).toBe("+33 6 61 23 45 67");
    expect(formatPhone("0661234567")).toBe("06 61 23 45 67");
    expect(formatPhone("06.61.23.45.67")).toBe("06 61 23 45 67");
    expect(formatPhone("+447911123456")).toBe("+44 791 112 345 6");
    expect(formatPhone("abc")).toBe("abc");
    expect(formatPhone(null)).toBe("");
  });
});
