# Going live on Omada: external portal + RADIUS

This is the setup for Quadri's network: Omada Software Controller 6.3.0.112 (192.168.0.103, Proxmox CT 103), ER605 v2 (192.168.0.1), SG2210P switch, EAP110-Outdoor v3 (192.168.0.122), Caddy in CT 100 (192.168.0.102), and the app + PostgreSQL + FreeRADIUS in CT 106 (192.168.0.131). TP-Link lists the EAP110-Outdoor v3 and the Omada Software Controller for "External RADIUS Server + External Web Portal" (FAQ 2912).

## How a guest gets online

```
Phone joins "Xcel Tech Wi-Fi" (VLAN 30, open)
  → Omada redirects it to https://voucher.xceltech.com.ng/portal?clientMac=..&apMac=..&ssidName=..
  → customer signs up / signs in (e-mail + password), buys a package if needed
  → taps "Connect to the internet"
  → app registers the phone's MAC on the account (2-device limit, one account per device)
     and mints a ONE-TIME username + password for that device (10 minutes)
  → the phone's browser posts them to the controller: OMADA_PORTAL_AUTH_URL (/portal/radius/browserauth)
  → controller → FreeRADIUS (CT 106, udp 1812) → app bridge (127.0.0.1:3000)
  → app accepts only if the token is valid AND its device MAC = Calling-Station-Id, and the
     account has time/data left → Access-Accept with Session-Timeout, Acct-Interim-Interval, limits
  → accounting Start / Interim / Stop (udp 1813) → the app debits time and data
  → when the balance runs out the app sends RFC 5176 Disconnect to RADIUS_COA_HOST
```

The account password never goes to the controller. Only the one-time login does, and it is useless without the matching phone MAC and only lives 10 minutes.

## 1. App settings (CT 106)

Add to `/etc/xcel/xcel.env` (generate the two secrets with `openssl rand -hex 24`):

```
RADIUS_MODE=omada_live
RADIUS_SHARED_SECRET=<secret 1 — also typed into Omada's RADIUS profile>
RADIUS_BRIDGE_TOKEN=<secret 2 — FreeRADIUS ↔ app only>
RADIUS_COA_HOST=192.168.0.103
RADIUS_COA_PORT=3799
OMADA_PORTAL_AUTH_URL=http://192.168.0.103:8088/portal/radius/browserauth
```

`OMADA_PORTAL_AUTH_URL` is where the phone posts the one-time login. Two options, to be tested on the real phone:

- **`http://192.168.0.103:8088/...` (start here).** Controller's HTTP portal port. No certificate warning. Some browsers may show a "form is not secure" notice because the portal page itself is HTTPS. The data sent is only the one-time login.
- **`https://192.168.0.103:8843/...`.** Controller's HTTPS portal port. Phones show a certificate warning unless the controller has a trusted certificate.

The ports are in Omada → Settings → System → Access Config ("Portal HTTP/HTTPS port").

Then `systemctl restart xcel`.

## 2. FreeRADIUS (CT 106)

```bash
bash /opt/xcel/app/infra/freeradius/live/install.sh
```

It installs FreeRADIUS 3, accepts only the controller (192.168.0.103), the AP (.122) and the gateway (.1), and forwards everything to the app. Watch it with `journalctl -u freeradius -f`.

Open the RADIUS ports in CT 106's firewall: add these lines inside `chain input` in `/etc/nftables.conf`, then `nft -f /etc/nftables.conf`:

```
ip saddr { 192.168.0.103, 192.168.0.122, 192.168.0.1 } udp dport { 1812, 1813 } accept
```

Quick local test (should print `Access-Reject` with "Your sign-in has expired"):

```bash
echo 'User-Name=xt-0000000000000000,User-Password=x,Calling-Station-Id=02-00-00-00-00-01' \
  | radclient -x 127.0.0.1:1812 auth "$(grep RADIUS_SHARED_SECRET /etc/xcel/radius.env | cut -d= -f2)"
```

## 3. Omada controller

1. **RADIUS profile.** Settings → Profiles → RADIUS Profile → Create:
   - Authentication server: 192.168.0.131, port 1812, secret = `RADIUS_SHARED_SECRET`.
   - Enable **RADIUS Accounting**: 192.168.0.131, port 1813, same secret.
   - Interim update: on, 60 seconds (if offered).
2. **Portal.** Settings → Authentication → Portal → Create:
   - SSID: `Xcel Tech Wi-Fi`.
   - Authentication type: **RADIUS Server**, with the profile above.
   - Portal customisation: **External Web Portal**, URL `https://voucher.xceltech.com.ng/portal`.
   - Landing page: the original URL or `https://voucher.xceltech.com.ng/dashboard`.
   - Disconnect / CoA: if the portal or profile has a "Disconnect Request" or "Dynamic Authorization" option, enable it, port 3799. This lets the app cut a guest off when their package runs out. If there is no such option, the Session-Timeout the app sends still ends the session on time.
3. **Pre-Authentication Access** (same portal page, Access Control):
   - 192.168.0.102/32 (Caddy, the portal page).
   - 192.168.0.103/32 (controller hand-off).
   - Your DNS servers, if listed separately.
4. **Gateway ACL** (from the VLAN step): Guests → 192.168.0.102 TCP 443, and Guests → 192.168.0.103 TCP 8088 and 8843, above the "block Guests → 192.168.0.0/24" rule.

## 4. DNS + certificate for voucher.xceltech.com.ng

The portal name must resolve to Caddy's LAN address (192.168.0.102) and carry a trusted certificate, or phones show warnings in the login sheet. Because 192.168.0.102 isn't reachable from the internet, Caddy gets the certificate with a **DNS challenge**, which needs an API key from whoever hosts the xceltech.com.ng DNS. Caddy site (CT 100) once that is in place:

```
voucher.xceltech.com.ng {
	tls {
		dns <provider> <api-token>
	}
	@private path /admin /admin/* /api/admin /api/admin/* /api/internal/*
	respond @private 404
	reverse_proxy 192.168.0.131:3000
}
```

## 5. First test

1. Phone joins `Xcel Tech Wi-Fi`. The login sheet opens on voucher.xceltech.com.ng/portal.
2. Sign up, then tap **Connect to the internet**. You should be online, and the free trial starts.
3. In /admin → Audit log: `radius.access_accept`, then accounting rows. Customers shows the phone registered.
4. Let the trial run out (or set a tiny package). The app should cut the session (`radius.disconnect…` rows), and the phone returns to the portal.

If anything fails, the useful logs are `journalctl -u freeradius -n 50`, `journalctl -u xcel -n 50`, and /admin → Audit log (`radius.portal_login_refused`, `radius.access_reject` with the reason).

## Things only the real hardware can answer

Each of these gets checked in the first test; none needs a code change to try:

- Which device sends RADIUS (controller vs AP). Both are allowed clients.
- Whether Omada sends Message-Authenticator (`require_message_authenticator`).
- Whether Omada honours Disconnect/CoA on 3799.
- Whether the ChilliSpot/WISPr octet and bandwidth attributes are applied. If not, use Omada's own rate limits.
- Which hand-off URL (8088 vs 8843) the phones accept without a warning.
