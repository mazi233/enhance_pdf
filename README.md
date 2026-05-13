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
