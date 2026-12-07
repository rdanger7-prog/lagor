#!/usr/bin/env bash
# Lagor - installs only what this kind of job needs (runs inside GitHub Actions)
KIND="${1:-}"
export DEBIAN_FRONTEND=noninteractive
echo "$HOME/.local/bin" >> "$GITHUB_PATH"
export PATH="$HOME/.local/bin:$PATH"

PIP_PKGS="requests"
APT_PKGS=""
case "$KIND" in
  ping)        exit 0 ;;
  dl|tr)       command -v aria2c >/dev/null || APT_PKGS="aria2" ;;
  yt|tw|mprobe) PIP_PKGS="requests yt-dlp[default]"
               command -v ffmpeg >/dev/null || APT_PKGS="ffmpeg" ;;
  st|analyze)  PIP_PKGS="requests yt-dlp[default,curl-cffi] playwright"
               command -v ffmpeg >/dev/null || APT_PKGS="ffmpeg" ;;
esac

# python packages and system tools install at the same time
python3 -m pip install -q -U --user --break-system-packages $PIP_PKGS &
PIP=$!

if [ -n "$APT_PKGS" ]; then
  sudo -E apt-get install -y -qq --no-install-recommends $APT_PKGS >/dev/null 2>&1 || {
    sudo -E apt-get update -qq >/dev/null
    sudo -E apt-get install -y -qq --no-install-recommends $APT_PKGS >/dev/null
  }
fi

wait $PIP || { echo "pip install failed, retrying"; python3 -m pip install -q -U --user --break-system-packages $PIP_PKGS; }

if [ "$KIND" = "st" ] || [ "$KIND" = "analyze" ]; then
  # Google Chrome is preinstalled on GitHub runners; only fetch Chromium when it is missing
  if ! command -v google-chrome >/dev/null && ! command -v google-chrome-stable >/dev/null; then
    python3 -m playwright install --with-deps chromium
  fi
fi
echo "tools ready for: $KIND"
