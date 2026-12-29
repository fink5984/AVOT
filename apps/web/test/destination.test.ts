import { describe, expect, it } from "vitest";
import { destinationOfAddresses, destinationOfCountry } from "@/lib/destination";

describe("where a parcel goes, by the country written in the address", () => {
  it.each(["ישראל", "Israel", "israel", " ISRAEL ", "IL", "il", "מדינת ישראל", "ישראל (ירושלים)", "Israel - Jerusalem", "State of Israel"])("%s is Israel", (c) => {
    expect(destinationOfCountry(c)).toBe("IL");
  });
  it.each(["ארצות הברית", "United States", "USA", "בלגיה", "Belgium", "Germany", "United Kingdom", "אנגליה", "Palestine"])("%s is abroad", (c) => {
    expect(destinationOfCountry(c)).toBe("ABROAD");
  });
  it("a missing country is unknown - never guessed to be abroad", () => {
    for (const c of [undefined, null, "", "   "]) expect(destinationOfCountry(c)).toBe("UNKNOWN");
  });
  it("the customer's destination is the country of the first address (the one a shipment is written to)", () => {
    expect(destinationOfAddresses([{ country: "United States" }, { country: "Israel" }])).toEqual({ destination: "ABROAD", country: "United States" });
    expect(destinationOfAddresses([{ country: "ישראל" }])).toEqual({ destination: "IL", country: "ישראל" });
    expect(destinationOfAddresses([])).toEqual({ destination: "UNKNOWN", country: null });
    expect(destinationOfAddresses(null)).toEqual({ destination: "UNKNOWN", country: null });
  });
});
