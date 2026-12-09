import { describe, test, expect } from "vitest";
import { quote } from "./ae-sql.js";

describe("quote", () => {
  test("wraps plain slugs in single quotes", () => {
    expect(quote("acme-corp")).toBe("'acme-corp'");
  });

  test("escapes backslashes before single quotes", () => {
    expect(quote("a'b")).toBe("'a''b'");
    expect(quote("a\\b")).toBe("'a\\\\b'");
    expect(quote("a\\'b")).toBe("'a\\\\''b'");
  });
});
