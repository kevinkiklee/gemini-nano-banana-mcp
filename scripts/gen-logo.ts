import { GoogleGenAI } from "@google/genai";
import * as fs from "node:fs/promises";
import * as path from "node:path";

const prompt = `A minimalist flat vector logo for a developer tool called "gemini-nano-banana-mcp" — an MCP server for AI image generation.

Subject: an unmistakable, obviously-a-banana shape as the hero — a confident crescent curve, wider in the middle, tapering at both ends, clearly readable as a banana at any size. The banana is oriented in a gentle arc (smile-up or diagonal). At ONE end of the banana (the stem end), instead of a normal banana stem, it transitions into a small stylized plug or connector — two short parallel prongs, or a simple USB/audio-jack silhouette — hinting that this banana "plugs in" as a server. The plug detail is small and subordinate; the banana shape dominates.

Color: rich golden yellow body (#F6C026 to #E5A813) with a single darker amber shadow band along the underside for subtle depth. A tiny glowing violet-to-cyan gradient accent (#8B5CF6 → #06B6D4) on the plug prongs, hinting at Gemini AI. No other colors.

Style: modern developer-brand mark. Bold clean vector shapes, crisp edges, generous padding around the icon, centered composition. Flat shading only — no photorealism, no heavy gradients, no outlines. Reminiscent of premium npm / GitHub organization avatars like Vercel, Supabase, tRPC.

Background: plain off-white (#FAFAFA), completely flat, no texture, no shadow.

Absolutely no text, no letters, no typography, no wordmark. Pure graphic icon only. Square 1:1 format, must read clearly at favicon size (32x32). High contrast, memorable, professional.`;

async function main() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    console.error("GEMINI_API_KEY required");
    process.exit(1);
  }

  const ai = new GoogleGenAI({ apiKey });
  console.log("Generating logo with gemini-3-pro-image-preview...");

  const response = await ai.models.generateContent({
    model: "gemini-3-pro-image-preview",
    contents: prompt,
    config: {
      responseModalities: ["TEXT", "IMAGE"],
      imageConfig: { aspectRatio: "1:1", imageSize: "2K" },
    },
  });

  const parts = response.candidates?.[0]?.content?.parts ?? [];
  const imagePart = parts.find((p: any) => p.inlineData);
  if (!imagePart?.inlineData?.data) {
    console.error("No image returned. Parts:", JSON.stringify(parts, null, 2));
    process.exit(1);
  }

  const buffer = Buffer.from(imagePart.inlineData.data, "base64");
  const outDir = path.resolve("web");
  await fs.mkdir(outDir, { recursive: true });
  const outPath = path.join(outDir, "logo.png");
  await fs.writeFile(outPath, buffer);
  console.log(`Logo saved: ${outPath} (${buffer.length} bytes)`);
}

main().catch((err) => {
  console.error("Failed:", err);
  process.exit(1);
});
