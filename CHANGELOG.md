# Changelog

All notable changes to this project are documented here.

## 0.1.0 - 2026-08-15

- Initial TypeScript ESM library and CLI for deterministic local Node CI/workspace diagnostics.
- Added npm, pnpm, Yarn, and Bun manager/lockfile checks, pnpm ancestor workspace detection, Node version metadata checks, safe symlink handling, and conservative GitHub Actions install-command checks.
- Added human, JSON, and GitHub annotation-equivalent output modes with CI exit codes.
