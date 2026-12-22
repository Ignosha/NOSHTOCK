#!/bin/sh
# Installs the engine as a service that restarts itself. Run on the server: sudo sh install.sh
set -e
id noshtock >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/noshtock noshtock
install -m 755 noshtock_daemon /usr/local/bin/noshtock_daemon
mkdir -p /etc/noshtock
[ -f /etc/noshtock/env ] || cat > /etc/noshtock/env <<'ENV'
NOSHTOCK_DIR=/var/lib/noshtock
# For real Kalshi orders, fill in the ID, put the private key in the file below, and set LIVE to 1.
KALSHI_KEY_ID=
KALSHI_KEY_FILE=/etc/noshtock/kalshi.pem
NOSHTOCK_LIVE=0
# Real futures too. Needs Kalshi's approval for perpetual futures on your account.
NOSHTOCK_FUTURES_LIVE=0
# Dollars you hold on Robinhood. Bets are sized against that plus Kalshi.
NOSHTOCK_OTHER_EQUITY=5
# Coins you hold on Robinhood, for example BTC,ETH
NOSHTOCK_HELD=
ENV
[ -f /etc/noshtock/kalshi.pem ] || : > /etc/noshtock/kalshi.pem
chown -R noshtock /etc/noshtock
chmod 600 /etc/noshtock/env /etc/noshtock/kalshi.pem
cat > /etc/systemd/system/noshtock.service <<'UNIT'
[Unit]
Description=NOSHTOCK engine
After=network-online.target
Wants=network-online.target
[Service]
User=noshtock
EnvironmentFile=/etc/noshtock/env
ExecStart=/usr/local/bin/noshtock_daemon
Restart=always
RestartSec=5
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now noshtock
echo "Running. See it work: journalctl -u noshtock -f"
