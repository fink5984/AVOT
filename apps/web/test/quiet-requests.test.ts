import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { changesNothingForSale } from "@/server/http";

const req = (path: string, method = "POST") => new Request(`https://example.test${path}`, { method });

describe("which requests start a look at the sales", () => {
  it("the agents' questions and a lot move do not", () => {
    expect(changesNothingForSale(req("/api/print/agent/claim"))).toBe(true);
    expect(changesNothingForSale(req("/api/print/agent/heartbeat"))).toBe(true);
    expect(changesNothingForSale(req("/api/agent/heartbeat"))).toBe(true);
    expect(changesNothingForSale(req("/api/catalogs/6afc5d12-0000-4000-8000-000000000000/lots/move"))).toBe(true);
  });
  it("an edit of a lot, a price or an approval does", () => {
    expect(changesNothingForSale(req("/api/lots/6afc5d12-0000-4000-8000-000000000000/price", "PATCH"))).toBe(false);
    expect(changesNothingForSale(req("/api/lots/6afc5d12-0000-4000-8000-000000000000", "PATCH"))).toBe(false);
    expect(changesNothingForSale(req("/api/inventory/6afc5d12-0000-4000-8000-000000000000/approve"))).toBe(false);
    expect(changesNothingForSale(req("/api/catalogs/6afc5d12-0000-4000-8000-000000000000/lots", "POST"))).toBe(false);
  });
});
