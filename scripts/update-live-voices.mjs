import { writeFile } from "node:fs/promises";

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) throw new Error("Set GEMINI_API_KEY before refreshing the voice catalog");

const ids = new Set();
const url = new URL("https://generativelanguage.googleapis.com/v1beta/voices?type=prebuilt&page_size=1000");
const pages = new Set();
for (;;) {
  const response = await fetch(url, {
    headers: { "x-goog-api-key": apiKey },
    redirect: "error",
    signal: AbortSignal.timeout(30000)
  });
  if (!response.ok) throw new Error(`Voice catalog HTTP ${response.status}`);
  const { voices, next_page_token: next } = await response.json();
  for (const { id, type } of voices) {
    if (type === "prebuilt" && /^[a-z0-9_-]{1,128}$/i.test(id)) ids.add(id);
  }
  if (!next) break;
  if (pages.has(next)) throw new Error("Voice catalog returned a duplicate page");
  pages.add(next);
  url.searchParams.set("page_token", next);
}

if (!ids.size) throw new Error("No prebuilt voice IDs received");
await writeFile(new URL("../src/shared/constants/liveVoices.json", import.meta.url),
  JSON.stringify([...ids].sort(), null, 2) + "\n");
console.log(`Updated ${ids.size} prebuilt voices`);
