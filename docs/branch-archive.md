# 历史分支归档清单

> 状态：**已执行**（2026-12-16）。
> 条件：已合并进 `main`、最后提交早于 2026-11-26（>20 天）、非 `main` / `develop` / `legacy/electron-v1`。
> 归档方式：本地与远端分支统一重命名为 `archive/<原分支名，/ 换成 ->`，**不删除任何分支**。
> 结果：本地 39 个、远端 76 个已改名；保留 `main`、`develop` 及 2.7.2 当次的 `fix/boot-ipc-and-scroll-anchor`、`docs/repo-tidy`。

## 归档分支（原分支名）

| 原分支名 | 最后提交 |
|---|---|
| `chore/cleanup-dead-code` | 2026-11-05 |
| `chore/release-2.6.10-beta` | 2026-11-05 |
| `chore/release-2.6.10` | 2026-11-05 |
| `chore/simplify-labels` | 2026-10-23 |
| `chore/ui-audit` | 2026-11-05 |
| `docs/changelog-2.3.0` | 2026-10-23 |
| `docs/onboarding-tour-plan` | 2026-10-23 |
| `docs/readme-2.3.0` | 2026-10-26 |
| `docs/sync-2.2.0` | 2026-10-16 |
| `docs/ui-refactor-plan` | 2026-11-06 |
| `feat/changelog-since` | 2026-10-26 |
| `feat/delete-local-files` | 2026-10-26 |
| `feat/feature-tour` | 2026-10-23 |
| `feat/hover-preview` | 2026-10-23 |
| `feat/list-ux-tweaks` | 2026-10-23 |
| `feat/prune-keep-pinned` | 2026-10-26 |
| `feat/screenshot-overlay` | 2026-10-27 |
| `feat/theme-mode` | 2026-10-23 |
| `feature/edit-save-into-history` | 2026-10-23 |
| `fix/2.1.10-disaster` | 2026-10-15 |
| `fix/beta-feedback` | 2026-11-05 |
| `fix/copy-list-flash` | 2026-11-05 |
| `fix/delete-path-honesty` | 2026-11-05 |
| `fix/detail-cancel-close` | 2026-10-23 |
| `fix/dpi-toggle-appearance` | 2026-10-23 |
| `fix/encrypt-index` | 2026-10-23 |
| `fix/install-guard` | 2026-11-05 |
| `fix/material-slider` | 2026-11-06 |
| `fix/material-theme-stability` | 2026-11-18 |
| `fix/motion-tokens` | 2026-11-05 |
| `fix/purge-fallback` | 2026-11-05 |
| `fix/review-p0-data-safety` | 2026-11-04 |
| `fix/ux-copy` | 2026-11-04 |
| `fix/window-frame-and-dedup-window` | 2026-11-03 |
| `perf/render-hot-path` | 2026-11-05 |
| `refactor/ui-state-tokens` | 2026-11-05 |
| `release/2.3.0` | 2026-10-23 |
| `test/2.6.10-beta` | 2026-11-05 |
| `test/purge-decision-unit` | 2026-11-05 |

## 说明
- 远端 `origin` 上已合并的旧分支（79 个）多数与本地同名；执行需另行确认后按 `archive/...` 重推并删旧 ref。
- 不删任何分支，只做归档改名。
