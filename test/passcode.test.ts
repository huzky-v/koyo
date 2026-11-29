import { describe, expect, test } from "bun:test";
import { checkPasscode, hashPasscode, isBcryptHash, passcodeProblem } from "../src/passcode";

describe("passcode rules", () => {
  test("needs at least 8 characters and at most 72 bytes", () => {
    expect(passcodeProblem("1234567")).not.toBeNull();
    expect(passcodeProblem("12345678")).toBeNull();
    expect(passcodeProblem("é".repeat(37))).not.toBeNull();
    expect(passcodeProblem("a".repeat(72))).toBeNull();
    expect(passcodeProblem("a".repeat(73))).not.toBeNull();
  });

  test("hashes with bcrypt and verifies", () => {
    const hash = hashPasscode("correct horse");
    expect(isBcryptHash(hash)).toBe(true);
    expect(hash).not.toContain("correct horse");
    expect(checkPasscode("correct horse", hash)).toBe(true);
    expect(checkPasscode("correct horsf", hash)).toBe(false);
    expect(checkPasscode("correct horse", "not-a-hash")).toBe(false);
  });
});
