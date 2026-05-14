# PDF 清晰度增强桌面应用

这是一个 Tauri 桌面壳，前端负责选择 PDF、设置输出路径并显示进度，后端通过 sidecar 调用 `enhance_pdf.py`。

## 开发运行

```bash
pnpm install
pnpm tauri:dev
```

当前仓库带了一个 macOS Apple Silicon 开发用 sidecar runner，会调用本机 `python3 enhance_pdf.py`。本机需要已经安装：

```bash
pip install -r requirements.txt
```

## 生产 sidecar

正式打包前建议先生成独立 Python 可执行文件：

```bash
python3 -m venv --system-site-packages .venv
.venv/bin/python -m pip install pyinstaller
pnpm run build:sidecar
```

然后构建桌面安装包：

```bash
pnpm tauri:build
```

## Windows x64 构建

macOS 可以交叉编译 Tauri/Rust 壳，但不能用 PyInstaller 直接生成 Windows
版 Python sidecar。Windows 包必须包含：

```text
src-tauri/binaries/enhance-pdf-x86_64-pc-windows-msvc.exe
```

推荐用 GitHub Actions：

1. 打开 Actions 里的 `build-windows-x64`
2. 手动运行 workflow
3. 下载 `pdf-enhance-windows-x64` artifact

如果在 Windows x64 机器上本机构建：

```powershell
python -m pip install -r requirements.txt
pnpm install
pnpm run release:windows-x64-native
```

如果已经从 Windows 机器拿到了 sidecar，并放到 `src-tauri/binaries/`，可以在
macOS 上交叉编译 NSIS 安装包：

```bash
pnpm run tauri:build:windows-x64-cross
```
