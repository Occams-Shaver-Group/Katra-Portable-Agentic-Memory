#!/usr/bin/env bash
# self-heal installer.
#
#   ./install.sh --user                 # user-mode watchdog units (no sudo)
#   sudo ./install.sh --grant-user $USER # one-time NOPASSWD allowlist
#   sudo ./install.sh --root            # system-wide install (root service)
set -euo pipefail

SRC="$(cd "$(dirname "$0")" && pwd)"
MODE="${1:---user}"
case "$MODE" in
  --root) MODE=root ;;
  --user) MODE=user ;;
  --grant-user) MODE=grant ;;
  -h|--help)
    echo "usage: $0 [--user|--root|--grant-user USER]"; exit 0 ;;
  *) echo "unknown mode: $MODE"; exit 1 ;;
esac

copy_app() {
  local app="$1"
  mkdir -p "$app"
  rm -rf "$app/selfheal" "$app/skills-md"
  cp -R "$SRC/selfheal" "$SRC/skills-md" "$app/"
  find "$app" -type d -name __pycache__ -prune -exec rm -rf {} +
  chmod -R u=rwX,go=rX "$app/selfheal" "$app/skills-md"
}

render_unit() {
  local template="$1" target="$2" app="$3" config="$4"
  sed -e "s|__APP_DIR__|$app|g" -e "s|__CONFIG__|$config|g" "$template" > "$target"
  chmod 644 "$target"
}

install_user() {
  local app="$HOME/.local/share/self-heal"
  local cfg_dir="$HOME/.config/self-heal"
  local cfg="$cfg_dir/config.json"
  local state="$HOME/.local/state/self-heal"
  local units="$HOME/.config/systemd/user"
  echo "== user-mode install -> $app"
  copy_app "$app"
  mkdir -p "$cfg_dir" "$state" "$units"
  chmod 700 "$cfg_dir" "$state"
  local fresh=0
  if [ ! -f "$cfg" ]; then
    cp "$SRC/config.example.json" "$cfg"
    sed -i.bak "s|\"state_dir\": \"/var/lib/self-heal\"|\"state_dir\": \"$state\"|" "$cfg"
    rm -f "$cfg.bak"
    fresh=1
    echo "  -> edit $cfg for this host before enabling the timer"
  fi
  chmod 600 "$cfg"
  render_unit "$SRC/install/self-heal-user.service" "$units/self-heal.service" "$app" "$cfg"
  cp "$SRC/install/self-heal.timer" "$units/self-heal.timer"
  chmod 644 "$units/self-heal.timer"
  systemctl --user daemon-reload
  if [ "$fresh" -eq 0 ]; then
    systemctl --user enable --now self-heal.timer
    systemctl --user start self-heal.service || true
  else
    echo "  -> after editing: systemctl --user enable --now self-heal.timer"
  fi
  echo "== user-mode installed"
  echo "   verify: systemctl --user status self-heal.timer"
  echo "   probe:  PYTHONPATH=$app python3 -m selfheal.cli --config $cfg probe"
  echo "   optional one-time grant: sudo $SRC/install.sh --grant-user $USER"
}

install_root() {
  [ "$(id -u)" -eq 0 ] || { echo "root mode needs sudo: sudo $0 --root"; exit 1; }
  local app="/opt/self-heal"
  local cfg_dir="/etc/self-heal"
  local cfg="$cfg_dir/config.json"
  local state="/var/lib/self-heal"
  echo "== root install -> $cfg_dir"
  copy_app "$app"
  mkdir -p "$cfg_dir" "$state"
  chmod 700 "$cfg_dir" "$state"
  local fresh=0
  if [ ! -f "$cfg" ]; then
    cp "$SRC/config.example.json" "$cfg"
    fresh=1
    echo "  -> edit $cfg for this host before enabling the timer"
  fi
  chmod 600 "$cfg"
  render_unit "$SRC/install/self-heal.service" /etc/systemd/system/self-heal.service "$app" "$cfg"
  cp "$SRC/install/self-heal.timer" /etc/systemd/system/self-heal.timer
  chmod 644 /etc/systemd/system/self-heal.timer
  systemctl daemon-reload
  if [ "$fresh" -eq 0 ]; then
    systemctl enable --now self-heal.timer
    systemctl start self-heal.service || true
  else
    echo "  -> after editing: systemctl enable --now self-heal.timer"
  fi
  echo "== root install done. Kill switch: sudo touch $cfg_dir/STOP"
  echo "   verify: systemctl status self-heal.timer"
}

grant_user() {
  local user="$1"
  [ "$(id -u)" -eq 0 ] || { echo "grant needs sudo: sudo $0 --grant-user $user"; exit 1; }
  id "$user" >/dev/null 2>&1 || { echo "no such user: $user"; exit 1; }
  local tmp
  tmp="$(mktemp)"
  sed "s|__USER__|$user|" "$SRC/install/self-heal-sudoers.in" > "$tmp"
  if ! visudo -cf "$tmp"; then
    echo "sudoers syntax check FAILED — not installing"; rm -f "$tmp"; exit 1
  fi
  install -m 440 -o root -g root "$tmp" /etc/sudoers.d/self-heal
  rm -f "$tmp"
  echo "== grant installed for $user (tailscale restart + true only)"
}

case "$MODE" in
  user) install_user ;;
  root) install_root ;;
  grant) grant_user "${2:-${SUDO_USER:-}}" ;;
esac
