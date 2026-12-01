#!/usr/bin/env bash
# Installs FreeRADIUS for the live Omada hotspot in the app container (CT 106).
# Run as root:  bash /opt/xcel/app/infra/freeradius/live/install.sh
# Reads RADIUS_SHARED_SECRET and RADIUS_BRIDGE_TOKEN from /etc/xcel/xcel.env (same values the
# app uses) and the NAS addresses below (override with env vars if yours differ).
set -euo pipefail
CONTROLLER_IP="${CONTROLLER_IP:-192.168.0.103}"
AP_IP="${AP_IP:-192.168.0.122}"
GATEWAY_IP="${GATEWAY_IP:-192.168.0.1}"
HERE="$(cd "$(dirname "$0")" && pwd)"
RADDB=/etc/freeradius/3.0

[ "$(id -u)" = 0 ] || { echo "run as root"; exit 1; }
set -a; . /etc/xcel/xcel.env; set +a
for v in RADIUS_SHARED_SECRET RADIUS_BRIDGE_TOKEN; do
  val="${!v:-}"
  [ "${#val}" -ge 16 ] || { echo "$v must be set (16+ characters) in /etc/xcel/xcel.env"; exit 1; }
done

apt-get install -y freeradius freeradius-rest freeradius-utils
systemctl stop freeradius || true

# Secrets for FreeRADIUS only (not the whole app env).
install -m 640 -o root -g freerad /dev/null /etc/xcel/radius.env
printf 'RADIUS_SHARED_SECRET=%s\nRADIUS_BRIDGE_TOKEN=%s\nTZ=UTC\n' "$RADIUS_SHARED_SECRET" "$RADIUS_BRIDGE_TOKEN" > /etc/xcel/radius.env

mkdir -p /etc/systemd/system/freeradius.service.d
cat > /etc/systemd/system/freeradius.service.d/xcel.conf <<'UNIT'
[Service]
EnvironmentFile=/etc/xcel/radius.env
UNIT

[ -f "$RADDB/clients.conf.dist" ] || cp "$RADDB/clients.conf" "$RADDB/clients.conf.dist"
sed -e "s/__CONTROLLER_IP__/$CONTROLLER_IP/" -e "s/__AP_IP__/$AP_IP/" -e "s/__GATEWAY_IP__/$GATEWAY_IP/" \
  "$HERE/clients.conf.template" > "$RADDB/clients.conf"
install -m 640 -o freerad -g freerad "$HERE/xcel_rest.mod" "$RADDB/mods-available/xcel_rest"
ln -sf ../mods-available/xcel_rest "$RADDB/mods-enabled/xcel_rest"
install -m 640 -o freerad -g freerad "$HERE/xcel-live.site" "$RADDB/sites-available/xcel-live"
rm -f "$RADDB/sites-enabled/default" "$RADDB/sites-enabled/inner-tunnel"
# The stock EAP module (WPA-Enterprise) needs the default sites' "Auth-Type EAP" section and
# refuses to load without it. The hotspot does not use EAP, so it is switched off.
rm -f "$RADDB/mods-enabled/eap"
ln -sf ../sites-available/xcel-live "$RADDB/sites-enabled/xcel-live"
chown -R freerad:freerad "$RADDB/clients.conf"

systemctl daemon-reload
# Config check (prints the reason if anything is wrong).
set -a; . /etc/xcel/radius.env; set +a
freeradius -XC >/tmp/freeradius-check.log 2>&1 && echo "FreeRADIUS config OK" || { tail -30 /tmp/freeradius-check.log; exit 1; }
systemctl enable --now freeradius
systemctl --no-pager status freeradius | head -5
echo "Done. Clients: controller $CONTROLLER_IP, AP $AP_IP, gateway $GATEWAY_IP. Logs: journalctl -u freeradius -f"
