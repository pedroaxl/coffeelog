import { describe, it, expect } from "vitest";
import { printGeometry } from "./printer";

describe("printGeometry", () => {
  // A 50 × 30 mm label at the B1's 203 dpi is 400 × 240 px; its head is 384 px.
  it("shrinks a landscape label to fit across the printhead", () => {
    const g = printGeometry(400, 240, 0, 384, "top");
    expect(g).toEqual({ width: 384, height: 230, scale: 0.96 });
  });

  it("swaps dimensions on a quarter turn, and needs no shrink when the short side runs across", () => {
    expect(printGeometry(400, 240, 90, 384, "top")).toEqual({ width: 240, height: 400, scale: 1 });
    expect(printGeometry(400, 240, 270, 384, "top")).toEqual({ width: 240, height: 400, scale: 1 });
  });

  it("keeps dimensions on a half turn", () => {
    expect(printGeometry(400, 240, 180, 384, "top").width).toBe(384);
  });

  it("measures the height against the head when the printer feeds sideways", () => {
    expect(printGeometry(400, 240, 0, 384, "left")).toEqual({ width: 400, height: 240, scale: 1 });
    expect(printGeometry(240, 400, 0, 384, "left").scale).toBe(0.96);
  });
});
