import { describe, it, expect } from "vitest";
import { GenerateImageInput, EditImageInput } from "./server.js";

describe("GenerateImageInput", () => {
  it("defaults to Nano Banana 3", () => {
    expect(GenerateImageInput.parse({ prompt: "a pear" }).model).toBe("nb3");
  });
  it("accepts 8K and the extreme aspect ratios", () => {
    const p = GenerateImageInput.parse({ prompt: "a pear", size: "8K", aspect_ratio: "1:8" });
    expect(p.size).toBe("8K");
    expect(p.aspect_ratio).toBe("1:8");
  });
  it("rejects an unknown model key", () => {
    expect(() => GenerateImageInput.parse({ prompt: "a pear", model: "nb4" })).toThrow();
  });
});

describe("EditImageInput", () => {
  it("defaults to Nano Banana 3 and still accepts pro", () => {
    expect(EditImageInput.parse({ image_path: "~/a.png", prompt: "x" }).model).toBe("nb3");
    expect(EditImageInput.parse({ image_path: "~/a.png", prompt: "x", model: "pro" }).model).toBe("pro");
  });
  it("accepts 8K", () => {
    expect(EditImageInput.parse({ image_path: "~/a.png", prompt: "x", size: "8K" }).size).toBe("8K");
  });
});
