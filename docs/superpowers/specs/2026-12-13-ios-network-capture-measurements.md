# iPhone network capture: measurements and acceptance

Lab iPhone `00008150-000E78612168C01C` (iOS 26, iCloud Private Relay on), Mac
`Rabindras-MacBook-Pro.local` at 192.168.0.102, phone at 192.168.0.101, one home Wi-Fi
(192.168.0.0/24). Node built from `rb/ios-network-capture` (02b28e1d) with
`XENON_IOS_CAPTURE_BIND=192.168.0.102` and `XENON_IOS_CAPTURE_ALLOW=192.168.0.0/24`; local Hub
image built from the same commit. Run on 2026-12-13/14, the phone driven through Appium via the
Hub.

## Setup

| Check | Result |
| --- | --- |
| `xenon-node ios-capture-setup` | Port 19100, PAC URL on the `.local` name, profile written |
| Phone resolves the Mac's `.local` name | Yes: the phone fetched its PAC from the `.local` URL |
| Proxy setting saved | **Not at first.** The phone had Configure Proxy: Off: Automatic had been chosen and the URL typed but not saved. Nothing reached the Node (tcpdump on en0 saw no packet to 19099 or 19100). After Configure Proxy > Automatic > URL > **Save** the page read Automatic, the phone fetched its PAC within seconds and connected to 19100. The setup text (command output and README) now says to tap Save and check. |
| Private Relay | On throughout; it did not stop capture of Safari or app traffic |
| Hub offers the phone for `network.capture` | Yes, once the PAC was fetched |

## Acceptance (plan Task 8)

| Step | Result |
| --- | --- |
| 2. Safari to an HTTPS site, `xenon:networkCapture: true` | Pass. `https://example.com` captured decrypted (GET 200, request and response headers, brotli body) in the live view (`xe:getRequests`) and in the session's HAR |
| 3. An app that pins | Pass. JioHotstar: `hf-apix.hotstar.com` refused the capture certificate ("the phone did not accept the capture certificate (Connection reset by peer)"), then was passed through untouched ("passed through without decryption"); the app's other hosts (`apix.hotstar.com`, `bifrost-api.hotstar.com`, image and ad CDNs, Firebase, AppsFlyer) were decrypted, and the app loaded its home screen normally |
| 4. Node stopped / started | Pass, see below |
| 5. Wi-Fi off during a capturing session | Pass. The HAR (526 bytes, no entries) carries the comment "No connection from the phone reached the Node's proxy during this session. Check that the phone is on Wi-Fi …" |
| 6. Internal host / the Mac's own address | Pass. The router's web page `http://192.168.0.1/` captured (29 entries: pages, scripts, a `POST /cgi/getParm`). The Hub's own page `http://192.168.0.102:4723/xenon/` loaded on the phone and was not captured (the PAC answers DIRECT for the Mac's own addresses) |
| HAR on the session page | Pass. The capturing session's `network_capture` artifact was AVAILABLE (7.8 MB, 97 entries) after the session ended |

## Node stopped (plan Task 0 (b), Task 8 step 4)

With the Node service stopped (`launchctl bootout`; nothing listening on the PAC port 19099 or
the phone's port 19100: the PAC server down and the proxy port refusing connections at once, cases
(b) and (d) of Task 0), Safari on the phone loaded a site it had not visited that session
quickly, with no noticeable delay. The phone did not lose its internet.

After the Node was started again, a new capturing session decrypted HTTPS at once
(`www.iana.org`, 9 entries, and the Calendar app's CalDAV sync) without touching the phone:
iOS went back to the proxy, and the phone still trusted the CA the restarted Node loaded from
`<state>.capture-ca.pem`.

Not measured: a black-holed proxy host (Task 0 (c), needs a pf rule) and the PAC server down
while the phone joins Wi-Fi (Task 0 (e)). Both leave iOS on DIRECT by the PAC's own fallback or
by having no PAC, and the phone keeps a working connection in the cases measured above.
