import { open, save } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { openPath } from "@tauri-apps/plugin-opener";
import { Command } from "@tauri-apps/plugin-shell";
import "./styles.css";

type Stage = "export" | "enhance" | "merge";

type ProgressEvent = {
  stage?: Stage | "start" | "done" | "cancelled" | "error";
  current?: number;
  total?: number;
  message?: string;
  ok?: boolean;
  output?: string;
  size_mb?: number;
  pages?: number;
  error?: string;
};

type ChildProcess = {
  kill: () => Promise<void>;
};

const stageOrder: Stage[] = ["export", "enhance", "merge"];
const stageState: Record<Stage, { current: number; total: number }> = {
  export: { current: 0, total: 0 },
  enhance: { current: 0, total: 0 },
  merge: { current: 0, total: 0 },
};

const selectInputButton = byId<HTMLButtonElement>("select-input");
const selectOutputButton = byId<HTMLButtonElement>("select-output");
const startButton = byId<HTMLButtonElement>("start-button");
const cancelButton = byId<HTMLButtonElement>("cancel-button");
const openOutputButton = byId<HTMLButtonElement>("open-output");
const inputPathField = byId<HTMLDivElement>("input-path");
const outputPathField = byId<HTMLDivElement>("output-path");
const dpiInput = byId<HTMLInputElement>("dpi-input");
const dpiValue = byId<HTMLOutputElement>("dpi-value");
const statusBadge = byId<HTMLSpanElement>("status-badge");
const progressFill = byId<HTMLDivElement>("progress-fill");
const progressLabel = byId<HTMLElement>("progress-label");
const logOutput = byId<HTMLPreElement>("log-output");
const pageCount = byId<HTMLElement>("page-count");
const fileSize = byId<HTMLElement>("file-size");

let inputPath = "";
let outputPath = "";
let currentChild: ChildProcess | null = null;
let cancelFilePath = "";
let isCancelling = false;
let forceKillTimer: number | null = null;
let stdoutBuffer = "";
let stderrBuffer = "";

selectInputButton.addEventListener("click", chooseInput);
selectOutputButton.addEventListener("click", chooseOutput);
startButton.addEventListener("click", startEnhancement);
cancelButton.addEventListener("click", stopEnhancement);
openOutputButton.addEventListener("click", () => {
  if (outputPath) {
    void openPath(outputPath).catch((error) => {
      appendLog(`打开输出失败: ${String(error)}`, "error");
    });
  }
});
dpiInput.addEventListener("input", () => {
  dpiValue.textContent = dpiInput.value;
});

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) {
    throw new Error(`Missing element #${id}`);
  }
  return element as T;
}

async function chooseInput() {
  const selected = await open({
    multiple: false,
    filters: [{ name: "PDF", extensions: ["pdf"] }],
  });

  if (typeof selected !== "string") {
    return;
  }

  inputPath = selected;
  outputPath = defaultOutputPath(selected);
  inputPathField.textContent = selected;
  outputPathField.textContent = outputPath;
  statusBadge.textContent = "已选择";
}

async function chooseOutput() {
  const selected = await save({
    defaultPath: outputPath || (inputPath ? defaultOutputPath(inputPath) : undefined),
    filters: [{ name: "PDF", extensions: ["pdf"] }],
  });

  if (typeof selected !== "string") {
    return;
  }

  outputPath = selected.toLowerCase().endsWith(".pdf") ? selected : `${selected}.pdf`;
  outputPathField.textContent = outputPath;
}

async function startEnhancement() {
  if (currentChild) {
    return;
  }

  if (!inputPath) {
    await chooseInput();
  }
  if (!inputPath) {
    return;
  }
  if (!outputPath) {
    outputPath = defaultOutputPath(inputPath);
    outputPathField.textContent = outputPath;
  }

  resetRunState();
  setBusy(true);

  const command = Command.sidecar("binaries/enhance-pdf", [
    "--input",
    inputPath,
    "--output",
    outputPath,
    "--dpi",
    dpiInput.value,
    "--scale",
    "1.0",
    "--image-format",
    "jpeg",
    "--jpeg-quality",
    "88",
    "--cancel-file",
    cancelFilePath,
    "--json",
  ]);

  command.stdout.on("data", (chunk) => readStreamChunk(chunk, "stdout"));
  command.stderr.on("data", (chunk) => readStreamChunk(chunk, "stderr"));
  command.on("error", (error) => {
    appendLog(String(error), "error");
    statusBadge.textContent = "启动失败";
    clearForceKillTimer();
    setBusy(false);
  });
  command.on("close", (data) => {
    currentChild = null;
    clearForceKillTimer();
    setBusy(false);
    if (isCancelling) {
      statusBadge.textContent = "已停止";
      appendLog("处理已停止");
    } else if (data.code === 0) {
      statusBadge.textContent = "完成";
      openOutputButton.disabled = !outputPath;
    } else {
      statusBadge.textContent = "失败";
      appendLog(`进程退出码: ${data.code}`, "error");
    }
  });

  try {
    currentChild = await command.spawn();
    isCancelling = false;
    statusBadge.textContent = "处理中";
  } catch (error) {
    appendLog(String(error), "error");
    statusBadge.textContent = "启动失败";
    setBusy(false);
  }
}

async function stopEnhancement() {
  if (!currentChild) {
    return;
  }
  isCancelling = true;
  cancelButton.disabled = true;
  statusBadge.textContent = "正在停止";
  appendLog("正在请求停止处理...");

  try {
    await invoke("request_cancel", { path: cancelFilePath });
  } catch (error) {
    appendLog(`写入停止信号失败: ${String(error)}`, "error");
  }

  forceKillTimer = window.setTimeout(() => {
    if (!currentChild) {
      return;
    }
    appendLog("停止等待超时，正在强制结束进程...", "error");
    void currentChild.kill().catch((error) => {
      appendLog(`强制停止失败: ${String(error)}`, "error");
    });
  }, 15000);
}

function readStreamChunk(chunk: string, source: "stdout" | "stderr") {
  if (source === "stderr") {
    stderrBuffer += chunk;
    const lines = stderrBuffer.split(/\r?\n/);
    stderrBuffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim()) {
        appendLog(line, "error");
      }
    }
    return;
  }

  stdoutBuffer += chunk;
  const lines = stdoutBuffer.split(/\r?\n/);
  stdoutBuffer = lines.pop() ?? "";
  for (const line of lines) {
    handleProgressLine(line);
  }
}

function handleProgressLine(line: string) {
  const trimmed = line.trim();
  if (!trimmed) {
    return;
  }

  try {
    applyProgress(JSON.parse(trimmed) as ProgressEvent);
  } catch {
    appendLog(trimmed);
  }
}

function applyProgress(event: ProgressEvent) {
  if (event.error) {
    appendLog(event.error, "error");
    statusBadge.textContent = "失败";
    return;
  }

  if (event.message) {
    appendLog(event.message);
  }

  if (event.stage && stageOrder.includes(event.stage as Stage)) {
    const stage = event.stage as Stage;
    updateStage(stage, event.current ?? 0, event.total ?? 0);
    setActiveStage(stage);
    updateTotalProgress();
  }

  if (event.stage === "done") {
    setProgress(100);
    statusBadge.textContent = "完成";
    openOutputButton.disabled = !outputPath;
    pageCount.textContent = String(event.pages ?? "-");
    fileSize.textContent = event.size_mb === undefined ? "-" : `${event.size_mb} MB`;
  }

  if (event.stage === "cancelled") {
    isCancelling = true;
    statusBadge.textContent = "已停止";
    clearForceKillTimer();
    appendLog("处理已停止");
  }
}

function updateStage(stage: Stage, current: number, total: number) {
  stageState[stage] = {
    current: Math.max(0, current),
    total: Math.max(0, total),
  };
  byId<HTMLElement>(`${stage}-count`).textContent = `${current}/${total}`;
  setStageProgress(stage);
}

function setStageProgress(stage: Stage) {
  const { current, total } = stageState[stage];
  const percent = total > 0 ? (current / total) * 100 : 0;
  byId<HTMLDivElement>(`${stage}-fill`).style.width = `${normalizePercent(percent)}%`;
}

function updateTotalProgress() {
  const totalUnits = stageOrder.reduce((sum, stage) => sum + stageState[stage].total, 0);
  if (totalUnits === 0) {
    setProgress(0);
    return;
  }

  const completedUnits = stageOrder.reduce((sum, stage) => {
    const { current, total } = stageState[stage];
    return sum + Math.min(current, total);
  }, 0);
  setProgress((completedUnits / totalUnits) * 100);
}

function setActiveStage(activeStage: Stage) {
  for (const stage of stageOrder) {
    const element = document.querySelector<HTMLElement>(`[data-stage="${stage}"]`);
    element?.classList.toggle("active", stage === activeStage);
  }
}

function setProgress(percent: number) {
  const normalized = normalizePercent(percent);
  progressFill.style.width = `${normalized}%`;
  progressLabel.textContent = `${normalized}%`;
}

function normalizePercent(percent: number) {
  return Math.max(0, Math.min(100, Math.round(percent)));
}

function setBusy(isBusy: boolean) {
  startButton.disabled = isBusy;
  cancelButton.disabled = !isBusy;
  selectInputButton.disabled = isBusy;
  selectOutputButton.disabled = isBusy;
  dpiInput.disabled = isBusy;
}

function resetRunState() {
  isCancelling = false;
  clearForceKillTimer();
  cancelFilePath = buildCancelFilePath();
  stdoutBuffer = "";
  stderrBuffer = "";
  logOutput.textContent = "";
  pageCount.textContent = "-";
  fileSize.textContent = "-";
  openOutputButton.disabled = true;
  setProgress(0);
  for (const stage of stageOrder) {
    updateStage(stage, 0, 0);
    document.querySelector<HTMLElement>(`[data-stage="${stage}"]`)?.classList.remove("active");
  }
}

function appendLog(message: string, level: "info" | "error" = "info") {
  const prefix = level === "error" ? "[error]" : "[info]";
  logOutput.textContent += `${prefix} ${message}\n`;
  logOutput.scrollTop = logOutput.scrollHeight;
}

function defaultOutputPath(path: string): string {
  const separatorIndex = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const directory = separatorIndex >= 0 ? path.slice(0, separatorIndex + 1) : "";
  const filename = separatorIndex >= 0 ? path.slice(separatorIndex + 1) : path;
  const stem = filename.replace(/\.pdf$/i, "");
  return `${directory}${stem}_清晰版.pdf`;
}

function buildCancelFilePath(): string {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}.cancel`;
  return `/tmp/enhance-pdf-${suffix}`;
}

function clearForceKillTimer() {
  if (forceKillTimer !== null) {
    window.clearTimeout(forceKillTimer);
    forceKillTimer = null;
  }
}
