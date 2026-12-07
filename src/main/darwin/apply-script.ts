// macOS 替换与回滚脚本，由 darwin/updater.ts 写入临时目录后以 /bin/sh 脱离父进程执行。
// 只依赖系统自带工具（/bin/sh、/usr/bin/plutil、/bin/ps、/bin/mv、/bin/rm、/bin/kill、/bin/sleep、/bin/date、/usr/bin/xattr），
// 不依赖 Python/Xcode CLT 或任何第三方程序。
export const APPLY_SH = `#!/bin/sh
set -u

CONFIG_PATH="\${1:-}"
if [ -z "$CONFIG_PATH" ]; then
  exit 1
fi
HELPER_DIR=$(/usr/bin/dirname "$CONFIG_PATH")

cleanup_helper() {
  if [ -n "\${HELPER_DIR:-}" ] && [ -d "$HELPER_DIR" ]; then
    case "$(/usr/bin/basename "$HELPER_DIR")" in
      tokendock-updater-*) /bin/rm -rf "$HELPER_DIR" 2>/dev/null || true ;;
    esac
  fi
}
trap cleanup_helper EXIT

read_json_string() {
  key="$1"
  file="$2"
  t=$(/usr/bin/plutil -type "$key" "$file" 2>/dev/null) || return 1
  if [ "$t" != "string" ]; then return 1; fi
  v=$(/usr/bin/plutil -extract "$key" raw -o - "$file" 2>/dev/null) || return 1
  trimmed=$(printf '%s' "$v" | /usr/bin/tr -d '[:space:]')
  if [ -z "$trimmed" ]; then return 1; fi
  printf '%s' "$v"
}

read_json_int() {
  key="$1"
  file="$2"
  t=$(/usr/bin/plutil -type "$key" "$file" 2>/dev/null) || return 1
  if [ "$t" != "integer" ]; then return 1; fi
  v=$(/usr/bin/plutil -extract "$key" raw -o - "$file" 2>/dev/null) || return 1
  case "$v" in
    ''|*[!0-9]*) return 1 ;;
  esac
  if [ "$v" -gt 2147483647 ]; then return 1; fi
  printf '%s' "$v"
}

is_semver() {
  case "$1" in
    *[!0-9.]*|''|.*|*.) return 1 ;;
  esac
  old_ifs=$IFS
  IFS=.
  set -- $1
  IFS=$old_ifs
  [ "$#" -eq 3 ] && [ -n "$1" ] && [ -n "$2" ] && [ -n "$3" ]
}

is_pid_alive() {
  pid="$1"
  if [ -z "$pid" ] || [ "$pid" -le 0 ] 2>/dev/null; then return 1; fi
  st=$(/bin/ps -o state= -p "$pid" 2>/dev/null | /usr/bin/tr -d '[:space:]')
  if [ -z "$st" ]; then return 1; fi
  case "$st" in
    Z*) return 1 ;;
    *) return 0 ;;
  esac
}

list_app_pids() {
  /bin/ps -ww -axo pid=,comm= 2>/dev/null | while IFS= read -r line; do
    trimmed=\${line#"\${line%%[![:space:]]*}"}
    pid=\${trimmed%%[[:space:]]*}
    rest=\${trimmed#"$pid"}
    comm=\${rest#"\${rest%%[![:space:]]*}"}
    case "$comm" in
      "\${APP_PREFIX}"*|"\${REAL_APP_PREFIX}"*)
        if [ -n "$pid" ] && [ "$pid" != "$$" ]; then
          printf '%s\\n' "$pid"
        fi
        ;;
    esac
  done
}

wait_app_exit() {
  timeout_ms="$1"
  parent_pid="\${2:-0}"
  elapsed=0
  step_ms=250
  step_s="0.25"
  if [ "$timeout_ms" -lt 1000 ]; then
    step_ms=100
    step_s="0.1"
  fi
  while :; do
    parent_alive=0
    if [ "$parent_pid" -gt 0 ] && is_pid_alive "$parent_pid"; then
      parent_alive=1
    fi
    app_pids=$(list_app_pids)
    if [ "$parent_alive" -eq 0 ] && [ -z "$app_pids" ]; then
      return 0
    fi
    if [ "$elapsed" -ge "$timeout_ms" ]; then
      return 1
    fi
    /bin/sleep "$step_s"
    elapsed=$((elapsed + step_ms))
  done
}

move_with_retry() {
  src="$1"
  dst="$2"
  elapsed=0
  step_ms=300
  step_s="0.3"
  if [ "$SWAP_RETRY_MS" -lt 1000 ]; then
    step_ms=100
    step_s="0.1"
  fi
  while :; do
    if [ ! -e "$dst" ] && [ ! -L "$dst" ]; then
      if /bin/mv "$src" "$dst" 2>/dev/null; then
        return 0
      fi
    fi
    if [ "$elapsed" -ge "$SWAP_RETRY_MS" ]; then
      return 1
    fi
    /bin/sleep "$step_s"
    elapsed=$((elapsed + step_ms))
  done
}

write_update_result() {
  ok_json="$1"
  code_json="$2"
  at=$(/bin/date -u +%Y-%m-%dT%H:%M:%SZ)
  tmp="\${RESULT_FILE}.tmp"
  printf '{"from":"%s","to":"%s","ok":%s,"code":%s,"at":"%s"}' "$FROM_VERSION" "$TO_VERSION" "$ok_json" "$code_json" "$at" > "$tmp" 2>/dev/null || {
    /bin/rm -f "$tmp" 2>/dev/null || true
    return 1
  }
  /bin/mv -f "$tmp" "$RESULT_FILE" 2>/dev/null || {
    /bin/rm -f "$tmp" 2>/dev/null || true
    return 1
  }
}

launch_app() {
  if [ -x "$EXE_PATH" ]; then
    "$EXE_PATH" >/dev/null 2>&1 &
    LAUNCHED_PID=$!
    return 0
  fi
  LAUNCHED_PID=""
  return 1
}

finish_failure() {
  code="$1"
  can_start_old="\${2:-1}"
  unset TOKENDOCK_UPDATE_VERIFY_TOKEN
  /bin/rm -f "$READY_FILE" 2>/dev/null || true
  /bin/rm -rf "$WORK_DIR" 2>/dev/null || true
  write_update_result "false" "\\"$code\\"" || true
  if [ "$can_start_old" -eq 1 ]; then
    launch_app || true
  fi
}

finish_rollback() {
  recovered_code="$1"
  restored="$2"
  if [ "$restored" -eq 1 ]; then
    finish_failure "$recovered_code" 1
    return
  fi
  if [ -d "$BACKUP_DIR" ]; then
    : > "\${BACKUP_DIR}/.tokendock-keep" 2>/dev/null || true
  fi
  finish_failure "rollback-failed" 0
}

wait_new_app_ready() {
  child_pid="$1"
  elapsed=0
  step_ms=250
  step_s="0.25"
  if [ "$LAUNCH_READY_MS" -lt 1000 ]; then
    step_ms=100
    step_s="0.1"
  fi
  while [ "$elapsed" -lt "$LAUNCH_READY_MS" ]; do
    if ! is_pid_alive "$child_pid"; then
      return 1
    fi
    if [ -f "$READY_FILE" ]; then
      token=$(read_json_string "token" "$READY_FILE" 2>/dev/null || true)
      if [ "$token" = "$READY_TOKEN" ]; then
        grace_elapsed=0
        grace_step_ms=250
        grace_step_s="0.25"
        if [ "$STABLE_GRACE_MS" -lt 1000 ]; then
          grace_step_ms=100
          grace_step_s="0.1"
        fi
        while [ "$grace_elapsed" -lt "$STABLE_GRACE_MS" ]; do
          if ! is_pid_alive "$child_pid"; then
            return 1
          fi
          /bin/sleep "$grace_step_s"
          grace_elapsed=$((grace_elapsed + grace_step_ms))
        done
        is_pid_alive "$child_pid"
        return $?
      fi
    fi
    /bin/sleep "$step_s"
    elapsed=$((elapsed + step_ms))
  done
  return 1
}

# 1. 校验并读取 config.json；任意字段不合法直接退出，由仍在运行的旧版报接手超时。
if [ ! -f "$CONFIG_PATH" ]; then
  exit 1
fi

APP_DIR=$(read_json_string "appDir" "$CONFIG_PATH") || exit 1
STAGING_DIR=$(read_json_string "stagingDir" "$CONFIG_PATH") || exit 1
WORK_DIR=$(read_json_string "workDir" "$CONFIG_PATH") || exit 1
BACKUP_DIR=$(read_json_string "backupDir" "$CONFIG_PATH") || exit 1
EXE_NAME=$(read_json_string "exeName" "$CONFIG_PATH") || exit 1
READY_TOKEN=$(read_json_string "readyToken" "$CONFIG_PATH") || exit 1
READY_FILE=$(read_json_string "readyFile" "$CONFIG_PATH") || exit 1
RESULT_FILE=$(read_json_string "resultFile" "$CONFIG_PATH") || exit 1
ACCEPTED_FILE=$(read_json_string "acceptedFile" "$CONFIG_PATH") || exit 1
FROM_VERSION=$(read_json_string "fromVersion" "$CONFIG_PATH") || exit 1
TO_VERSION=$(read_json_string "toVersion" "$CONFIG_PATH") || exit 1

PARENT_PID=$(read_json_int "parentPid" "$CONFIG_PATH") || exit 1
WAIT_EXIT_MS=$(read_json_int "waitExitTimeoutMs" "$CONFIG_PATH") || exit 1
SWAP_RETRY_MS=$(read_json_int "swapRetryTimeoutMs" "$CONFIG_PATH") || exit 1
LAUNCH_READY_MS=$(read_json_int "launchReadyTimeoutMs" "$CONFIG_PATH") || exit 1
STABLE_GRACE_MS=$(read_json_int "stableGraceMs" "$CONFIG_PATH") || exit 1

if [ "$PARENT_PID" -eq 0 ]; then exit 1; fi
if ! is_semver "$FROM_VERSION" || ! is_semver "$TO_VERSION"; then exit 1; fi

# 2. 原子写接手确认文件，通知旧版主进程可以安全退出。
ACCEPT_TMP="\${ACCEPTED_FILE}.tmp"
printf '%s' "$READY_TOKEN" > "$ACCEPT_TMP" 2>/dev/null || exit 1
/bin/mv -f "$ACCEPT_TMP" "$ACCEPTED_FILE" 2>/dev/null || {
  /bin/rm -f "$ACCEPT_TMP" 2>/dev/null || true
  exit 1
}

APP_DIR_CLEAN="\${APP_DIR%/}"
REAL_APP_DIR=$(cd "$APP_DIR_CLEAN" 2>/dev/null && pwd -P || printf '%s' "$APP_DIR_CLEAN")
APP_PREFIX="\${APP_DIR_CLEAN}/Contents/"
REAL_APP_PREFIX="\${REAL_APP_DIR%/}/Contents/"
EXE_PATH="\${APP_DIR_CLEAN}/Contents/MacOS/\${EXE_NAME}"

# 3. 等待旧版主进程及 .app 内所有子进程退出。
app_exited=0
if wait_app_exit "$WAIT_EXIT_MS" "$PARENT_PID"; then
  app_exited=1
  /bin/sleep 0.3
fi

# 主进程若在等接手确认时超时，会删除 config.json 撤回这次更新。
if [ ! -f "$CONFIG_PATH" ]; then
  exit 0
fi

if [ "$app_exited" -ne 1 ]; then
  finish_failure "swap-failed" 1
  exit 0
fi

# 4. 原子互换 .app 目录（同分区 rename）。
if ! move_with_retry "$APP_DIR_CLEAN" "$BACKUP_DIR"; then
  finish_failure "swap-failed" 1
  exit 0
fi

if ! move_with_retry "$STAGING_DIR" "$APP_DIR_CLEAN"; then
  restored=0
  if move_with_retry "$BACKUP_DIR" "$APP_DIR_CLEAN"; then
    restored=1
  fi
  finish_rollback "swap-failed" "$restored"
  exit 0
fi

# 5. 清除可能残留的隔离属性，带上校验令牌启动新版并观察是否就绪稳定。
/usr/bin/xattr -dr com.apple.quarantine "$APP_DIR_CLEAN" 2>/dev/null || true
export TOKENDOCK_UPDATE_VERIFY_TOKEN="$READY_TOKEN"
LAUNCHED_PID=""
ready=0
if launch_app && [ -n "$LAUNCHED_PID" ]; then
  if wait_new_app_ready "$LAUNCHED_PID"; then
    ready=1
  fi
fi

if [ "$ready" -eq 1 ]; then
  /bin/rm -f "$READY_FILE" 2>/dev/null || true
  : > "\${BACKUP_DIR}/.tokendock-done" 2>/dev/null || true
  /bin/rm -rf "$BACKUP_DIR" 2>/dev/null || true
  /bin/rm -rf "$WORK_DIR" 2>/dev/null || true
  write_update_result "true" "null" || true
  exit 0
fi

# 6. 新版未能在规定时间内就绪或稳定：终止新版进程并自动换回旧版。
if [ -n "$LAUNCHED_PID" ]; then
  /bin/kill -TERM "$LAUNCHED_PID" 2>/dev/null || true
fi
for p in $(list_app_pids); do
  /bin/kill -TERM "$p" 2>/dev/null || true
done
if ! wait_app_exit 2000 0; then
  if [ -n "$LAUNCHED_PID" ]; then
    /bin/kill -KILL "$LAUNCHED_PID" 2>/dev/null || true
  fi
  for p in $(list_app_pids); do
    /bin/kill -KILL "$p" 2>/dev/null || true
  done
  wait_app_exit "$WAIT_EXIT_MS" 0 || true
fi
if [ -n "$LAUNCHED_PID" ]; then
  wait "$LAUNCHED_PID" 2>/dev/null || true
fi

FAILED_DIR="\${WORK_DIR}/failed"
restored=0
if [ ! -e "$APP_DIR_CLEAN" ] || move_with_retry "$APP_DIR_CLEAN" "$FAILED_DIR"; then
  /bin/rm -rf "$FAILED_DIR" 2>/dev/null || true
  if move_with_retry "$BACKUP_DIR" "$APP_DIR_CLEAN"; then
    restored=1
  fi
fi
finish_rollback "launch-failed" "$restored"
`;
