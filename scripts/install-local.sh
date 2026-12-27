#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "==> Typechecking..."
npm run typecheck

echo "==> Running unit tests..."
npm test

echo "==> Building extension & webview bundles..."
npm run build

VERSION="$(node -p "require('./package.json').version")"
NAME="$(node -p "require('./package.json').name")"
VSIX_FILE="${NAME}-${VERSION}.vsix"

echo "==> Packaging ${VSIX_FILE}..."
npx vsce package --no-dependencies --allow-missing-repository --skip-license --out "${VSIX_FILE}"

echo "==> Installing ${VSIX_FILE} into VS Code..."
code --install-extension "${VSIX_FILE}" --force

echo ""
echo "Done! Installed ${VSIX_FILE}."
echo "Run 'Developer: Reload Window' in VS Code if it is already open."
