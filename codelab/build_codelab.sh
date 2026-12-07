#!/usr/bin/env bash
# Build the official Google/QNX `claat` HTML Codelab into docs/ for GitHub Pages.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CODELAB_ID="qnx8-live-microkernel-debugging"
MD_FILE="${SCRIPT_DIR}/${CODELAB_ID}.md"
OUT_DIR="${SCRIPT_DIR}/docs"

# Auto-locate claat binary: repo-parent tools/bin/claat first, then PATH
CLAAT_BIN=""
if [[ -x "${SCRIPT_DIR}/../../tools/bin/claat" ]]; then
  CLAAT_BIN="${SCRIPT_DIR}/../../tools/bin/claat"
elif command -v claat >/dev/null 2>&1; then
  CLAAT_BIN="$(command -v claat)"
else
  echo "[ERROR] 'claat' binary not found at ../../tools/bin/claat or on PATH." >&2
  echo "        Install via: git clone https://github.com/qnx/tools && cd tools/claat && go install" >&2
  exit 1
fi

if [[ ! -f "${MD_FILE}" ]]; then
  echo "[ERROR] Missing codelab Markdown source: ${MD_FILE}" >&2
  exit 1
fi

echo "[codelab] Using claat: ${CLAAT_BIN}"
mkdir -p "${OUT_DIR}"
rm -rf "${OUT_DIR:?}/${CODELAB_ID}"

(
  cd "${SCRIPT_DIR}"
  "${CLAAT_BIN}" export -f html -o "${OUT_DIR}" "${CODELAB_ID}.md"
)

# Copy SVG/image assets cleanly into exported codelab directory
if [[ -d "${SCRIPT_DIR}/assets" ]]; then
  mkdir -p "${OUT_DIR}/${CODELAB_ID}/assets"
  cp -R "${SCRIPT_DIR}/assets/." "${OUT_DIR}/${CODELAB_ID}/assets/"
fi

# Generate GitHub Pages root redirect at docs/index.html
cat > "${OUT_DIR}/index.html" <<'EOF'
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>QNX-Lens Codelab — Live QNX OS 8.0 Microkernel Debugging</title>
  <meta http-equiv="refresh" content="0; url=./qnx8-live-microkernel-debugging/" />
  <style>
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      background: #0b1017;
      color: #e2e8f0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .card {
      max-width: 540px;
      padding: 28px 32px;
      border: 1px solid #1e293b;
      border-radius: 12px;
      background: #0f172a;
      text-align: center;
    }
    h1 { font-size: 20px; margin: 0 0 10px; color: #f8fafc; }
    p { font-size: 14px; color: #94a3b8; margin: 0 0 18px; line-height: 1.5; }
    a {
      display: inline-block;
      padding: 10px 18px;
      border-radius: 8px;
      background: #0284c7;
      color: #ffffff;
      text-decoration: none;
      font-weight: 600;
      font-size: 14px;
    }
    a:hover { background: #0369a1; }
  </style>
</head>
<body>
  <main class="card">
    <h1>Live QNX OS 8.0 Microkernel Debugging Codelab</h1>
    <p>Redirecting to the interactive QNX Codelab (<code>claat</code>)...</p>
    <a href="./qnx8-live-microkernel-debugging/">Open Codelab →</a>
  </main>
</body>
</html>
EOF

echo "[codelab] Export complete:"
echo "  - ${OUT_DIR}/${CODELAB_ID}/index.html"
echo "  - ${OUT_DIR}/index.html"
