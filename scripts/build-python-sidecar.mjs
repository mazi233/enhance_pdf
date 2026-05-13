import { execFileSync } from "node:child_process";
import { existsSync, chmodSync, copyFileSync, mkdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const isWindows = process.platform === "win32";
const venvPython = isWindows
  ? join(root, ".venv", "Scripts", "python.exe")
  : join(root, ".venv", "bin", "python");
const python = existsSync(venvPython) ? venvPython : isWindows ? "python" : "python3";

try {
  execFileSync(python, ["-m", "PyInstaller", "--version"], { stdio: "ignore" });
} catch {
  console.error("PyInstaller is not available.");
  console.error("Create a venv and install dependencies first:");
  console.error("  python3 -m venv --system-site-packages .venv");
  console.error("  .venv/bin/python -m pip install pyinstaller");
  process.exit(1);
}

execFileSync(
  python,
  ["-m", "PyInstaller", "--clean", "--onefile", "--name", "enhance-pdf", "enhance_pdf.py"],
  { cwd: root, stdio: "inherit" },
);

const hostTuple = execFileSync("rustc", ["--print", "host-tuple"], {
  encoding: "utf8",
}).trim();
const executableExt = isWindows ? ".exe" : "";
const source = join(root, "dist", `enhance-pdf${executableExt}`);
const targetDir = join(root, "src-tauri", "binaries");
const target = join(targetDir, `enhance-pdf-${hostTuple}${executableExt}`);

mkdirSync(targetDir, { recursive: true });
copyFileSync(source, target);
chmodSync(target, 0o755);

console.log(`Sidecar written to ${relative(root, target)}`);
