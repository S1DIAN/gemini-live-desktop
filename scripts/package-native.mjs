import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

const release = resolve(process.env.CARGO_TARGET_DIR ?? "src-tauri/target", "release");
const folder = resolve("artifacts", "Gemini Live Desktop");
const archive = resolve("artifacts", "Gemini-Live-Desktop-Windows-x64.zip");
mkdirSync(folder, { recursive: true });
const files = ["Gemini Live Desktop.exe"];
copyFileSync(join(release, "gemini-live-desktop.exe"), join(folder, files[0]));
// The Windows GNU build loads this library dynamically. MSVC normally links it statically.
const loader = "WebView2Loader.dll";
if (existsSync(join(release, loader))) {
  copyFileSync(join(release, loader), join(folder, loader));
  files.push(loader);
}
execFileSync("tar.exe", ["-a", "-cf", archive, "-C", folder, ...files], { windowsHide: true });
console.log(archive);
