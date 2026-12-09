import { describe, expect, it } from "vitest";
import { inputHashOf } from "../src/server/services/designs";
import { profileShowsLotNumber } from "../src/server/design/plan";
describe("cover fingerprint", () => {
  it("a Bidspirit cover does not depend on the lot number; another profile does", () => {
    const plan = (profile: string) => ({ profile }) as never;
    const subject = (n: number) => ({ lotNumber: n, houseName: "אבות", lotCompositionVersion: null, headline: "h", description: "d" }) as never;
    expect(inputHashOf(plan("bidspirit_large"), {} as never, subject(1), {})).toBe(inputHashOf(plan("bidspirit_large"), {} as never, subject(2), {}));
    expect(inputHashOf(plan("bidspirit"), {} as never, subject(1), {})).toBe(inputHashOf(plan("bidspirit"), {} as never, subject(2), {}));
    expect(inputHashOf(plan("wide"), {} as never, subject(1), {})).not.toBe(inputHashOf(plan("wide"), {} as never, subject(2), {}));
    expect(profileShowsLotNumber("square")).toBe(true);
  });
});
