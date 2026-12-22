# NOSHTOCK server

The Kalshi engine without a window, for a small Linux server near the exchanges.

1. Copy these files to the server. Use the `arm64` download for an Oracle Ampere machine and `x86_64` for the others.
2. Run `sudo sh install.sh`. It starts on paper.
3. Watch it: `journalctl -u noshtock -f`. The `hot` note shows how long a decision takes.

For real orders, put your key ID in `/etc/noshtock/env`, paste the private key into `/etc/noshtock/kalshi.pem`, set `NOSHTOCK_LIVE=1`, then run `sudo systemctl restart noshtock`.

- **Do not run this live while the Mac app is also live on Kalshi.** Each keeps its own records, so they could bet on the same thing twice.
- It does not trade Robinhood. That sign-in stays in the Mac app.
- A server has no keychain. The key is a file only this service can read.
