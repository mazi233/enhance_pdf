import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const sidecar = join(
  root,
  "src-tauri",
  "binaries",
  "enhance-pdf-x86_64-pc-windows-msvc.exe",
);

if (!existsSync(sidecar)) {
  console.error("Missing Windows x64 sidecar:");
  console.error(`  ${sidecar}`);
  console.error("");
  console.error("PyInstaller cannot create a Windows executable from macOS.");
  console.error("Build the sidecar on Windows first:");
  console.error("  python -m pip install -r requirements.txt");
  console.error("  pnpm run build:sidecar");
  console.error("");
  console.error("Then rerun from macOS:");
  console.error("  pnpm run tauri:build:windows-x64-cross");
  process.exit(1);
}
