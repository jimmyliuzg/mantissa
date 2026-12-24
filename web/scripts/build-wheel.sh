#!/usr/bin/env bash
# Build the mantissa wheel for the Pyodide engine and copy it into
# web/public/vendor/. CI calls this before `vite build`.
set -euo pipefail
cd "$(dirname "$0")/../.."

PYTHON_BIN="${PYTHON:-python3}"
if ! command -v "$PYTHON_BIN" >/dev/null 2>&1; then
  PYTHON_BIN="python"
fi

PKG_NAME=$("$PYTHON_BIN" -c "import tomllib; print(tomllib.load(open('pyproject.toml','rb'))['project']['name'])")
VERSION=$("$PYTHON_BIN" -c "
import pathlib, re
text = pathlib.Path('src/retirement_planner/__init__.py').read_text(encoding='utf-8')
match = re.search(r'^__version__\s*=\s*[\"\']([^\"\']+)[\"\']', text, re.M)
if not match:
    raise SystemExit('Could not find __version__ in src/retirement_planner/__init__.py')
print(match.group(1))
")

echo "==> building ${PKG_NAME}-${VERSION} wheel"
OUT_DIR=$(mktemp -d /tmp/mantissa-wheel.XXXXXX)
trap 'rm -rf "$OUT_DIR"' EXIT
if "$PYTHON_BIN" -c "import build" >/dev/null 2>&1; then
  "$PYTHON_BIN" -m build --wheel --outdir "$OUT_DIR" 2>&1 | tail -n 5
elif command -v uv >/dev/null 2>&1; then
  uv build --wheel --out-dir "$OUT_DIR" 2>&1 | tail -n 5
else
  echo "Neither '${PYTHON_BIN} -m build' nor 'uv' is available to build the wheel." >&2
  exit 1
fi

mkdir -p web/public/vendor
WHEEL_FILE=$(ls "$OUT_DIR/${PKG_NAME}-${VERSION}-"*.whl | head -n 1)
if [ -z "$WHEEL_FILE" ]; then
  echo "wheel not found for ${PKG_NAME}-${VERSION}" >&2
  exit 1
fi
rm -f web/public/vendor/"${PKG_NAME}"-*.whl
cp "$WHEEL_FILE" "web/public/vendor/${PKG_NAME}-${VERSION}-py3-none-any.whl"
ls -la web/public/vendor/
