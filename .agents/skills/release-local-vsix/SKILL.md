---
name: release-local-vsix
description: >-
  Use this skill when packaging, testing, or installing a local DataGrid VSIX build
  into VS Code after making changes to the extension host or SolidJS webview UI.
---

# Release & Install Local DataGrid VSIX

Use this procedure whenever the user asks to package, rebuild, or install DataGrid locally in VS Code.

## Steps

1. **Run the streamlined build, verify, package, and install script:**
   ```bash
   bash scripts/install-local.sh
   ```
   This script automatically runs:
   - `npm run typecheck` (both extension host and `webview-ui`)
   - `npm test` (Vitest unit suite)
   - `npm run build` (minified `esbuild` bundle + Vite multi-entry webview build)
   - `npx vsce package --no-dependencies --allow-missing-repository --skip-license`
   - `code --install-extension datagrid-<version>.vsix --force`

2. **If packaging only (without installing):**
   ```bash
   npm run typecheck && npm test && npm run package
   ```

3. **Verify output:**
   - Confirm `tsc --noEmit` exits `0` for both host and webview.
   - Confirm all Vitest tests pass.
   - Confirm the generated `.vsix` only includes `package.json`, `dist/extension.js`, `dist/webview/**`, and `media/**` (per `.vscodeignore`).
   - Remind the user to run **Developer: Reload Window** in VS Code if an older version is already loaded.
