#!/bin/bash
# 把仓库历史重写为 0.1.0 → 0.1.1 两个提交，并推送到远端。
#
# 为什么要用脚本：当前会话的文件沙箱对 .git 目录只读，无法执行 commit/push。
# 本脚本在仓库根目录用你本机身份运行即可。
#
# 用法：
#   bash scripts/rewrite-history-0.1.1.sh
#
# 前置条件：工作区已包含 0.1.1 的全部改动（版本号、README、CHANGELOG 等）。
#
# 原理：用 `git commit-tree` 在 0.1.0 之上创建一个新提交对象，再让 main
# 指向它。全程不切换分支、不触碰工作区文件，因此不存在「本地改动会被覆盖」
# 的问题，中途失败也不会留下半成品。
#
# 警告：本脚本会改写历史并强制推送到 origin/main。执行前请确认：
#   - 远端仓库没有其他人正在基于旧提交工作
#   - 你已经读过下面的每个步骤

set -euo pipefail

cd "$(dirname "$0")/.."

ORIGIN_URL="https://github.com/ZachZou-logs/dsh-task-alerts.git"
BASE_COMMIT="8896379"        # v0.1.0
BACKUP_BRANCH="backup-before-rewrite"
MSG="feat: v0.1.1 — 修复 Windows 通知完全不弹、连续两轮第二轮丢失"

echo "==> 仓库：$(pwd)"
echo

# --- 1. 安全网 -------------------------------------------------------------
# 把当前 HEAD（含所有旧提交）留在一个备份分支上。即使改写后后悔，
# 用 `git checkout backup-before-rewrite` 就能找回全部历史。
if git show-ref --verify --quiet "refs/heads/$BACKUP_BRANCH"; then
  echo "==> 备份分支 $BACKUP_BRANCH 已存在，跳过创建"
else
  echo "==> 创建备份分支 $BACKUP_BRANCH（指向当前 HEAD）"
  git branch "$BACKUP_BRANCH"
fi

echo "==> 暂存全部改动（不提交到当前分支，仅为生成树对象）"
git add -A

TREE=$(git write-tree)
echo "==> 新工作区树：$TREE"
echo

# --- 2. 在 0.1.0 之上创建新提交对象 ----------------------------------------
# commit-tree 只写对象库，不移动任何引用、不改工作区。
echo "==> 在 $BASE_COMMIT 之上创建 0.1.1 提交"
NEW_COMMIT=$(git commit-tree "$TREE" -p "$BASE_COMMIT" -m "$MSG")
echo "    新提交：$NEW_COMMIT"
echo

# --- 3. 确认这棵树确实包含 0.1.1 的内容 -----------------------------------
# 防止把 0.1.0 的旧内容误当成新版本。
if ! git show "$NEW_COMMIT:package.json" | grep -q '"version": "0.1.1"'; then
  echo "!! 新提交里 package.json 的版本号不是 0.1.1，已中止（未改动 main）"
  exit 1
fi
echo "==> 校验通过：package.json 版本为 0.1.1"
echo

# --- 4. 让 main 指向新提交 -------------------------------------------------
# --soft 不触碰工作区与索引：你的文件与暂存状态保持原样。
echo "==> 把 main 指向新提交"
git reset --soft "$NEW_COMMIT"

echo
echo "==> 新历史："
git log --oneline
echo
echo "==> 工作区状态（应显示为已提交、无改动）："
git status --short || true
echo

# --- 5. 推送 ---------------------------------------------------------------
echo "==> 即将强制推送到 $ORIGIN_URL 的 main"
echo "    按 Ctrl+C 可在此中止。本地历史已经改好，可随时续推："
echo "    git push --force-with-lease origin main"
read -r -p "    确认推送？输入 yes 继续：" CONFIRM
if [ "$CONFIRM" != "yes" ]; then
  echo "==> 已取消推送。本地历史已重写。"
  exit 0
fi

git push --force-with-lease origin main

echo
echo "==> 完成。"
echo "    备份分支：$BACKUP_BRANCH（含全部旧提交）"
echo "    确认无误后删除：git branch -D $BACKUP_BRANCH"