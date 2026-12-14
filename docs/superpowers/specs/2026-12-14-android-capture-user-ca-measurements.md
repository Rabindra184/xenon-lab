# Android user CA: measurements and acceptance

Lab phone Samsung Galaxy S9+ `381103b720057ece` (SM-G965F, Android 10, Chrome 159) over USB on
`Rabindras-MacBook-Pro`. Node and local Hub image (`xenon/hub:android-ca-3f1059c5`) built from
`rb/android-capture-user-ca` at 3f1059c5. Run on 2026-12-14; the phone was driven through Appium
via the Hub, nobody touched it.

## Setup

| Check | Result |
| --- | --- |
| `xenon-node android-capture-setup --serial 381103b720057ece` | Pushed `Download/xenon-capture-ca.crt`, opened Settings › Security, wrote `<state>.android-capture.json` (0600) and printed the steps and the `debug-overrides` snippet |
| Run without the Node's environment | Refused "start the Node once first": it looked for the CA under the default Node name, not the service's `XENON_NODE_NAME`. Run with the service's name it worked. The refusal now names the state it looked at and the variables to set, as `ios-capture-setup` does |
| Samsung's certificate picker | **Showed "No files" at first.** Biometrics and security › Other security settings › Install from device storage opened My Files' picker, which lists only files the media index has seen; a file pushed over adb is not indexed. After `am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file:///sdcard/Download/xenon-capture-ca.crt` the picker listed it. The setup command now sends that broadcast after the push (bb90de29) |
| Install | Picked the file, named it "Xenon capture CA", Used for: VPN and apps, OK. The phone did not ask for its screen lock. User certificates then listed "Xenon capture CA, Installed for VPN and apps" |

## Acceptance (plan Task 5)

| Step | Result |
| --- | --- |
| 1. A capturing start on the set-up phone | Pass. The Hub audited `caInstalled: false`, `caReason: "user_ca"` |
| 2. Chrome | Pass. `GET 200 https://example.com/?xenon-user-ca` and `/s.js` decrypted in the live view and the HAR, with Chrome's own requests (`www.google.com`, `accounts.google.com`, `update.googleapis.com`). Chrome was opened as an app with a link: Appium has no Chromedriver for Chrome 159, which does not matter to capture |
| 3. A debug app with the snippet | Pass. `spikes/android-user-ca-app` (debug build, `debug-overrides` trusting user CAs) showed "HTTP 200"; the capture holds `GET 200 https://example.com/?xenon-debug-app` with its `Dalvik/2.1.0 … SM-G965F` user agent, headers and body |
| 4. Apps without the snippet keep working | Pass. Play Store services (`prod-lt-playstoregatewayadapter-pa.googleapis.com`) and the Safe Browsing relay (`ohttp-relay-safebrowsing-android.google.fastly-edge.com`) refused the certificate ("the phone did not accept the capture certificate (received fatal alert: CertificateUnknown)") and were then passed through untouched |
| 5. The record names another CA | Pass. With `ca_sha256` set to `"00"` the next capturing start audited `caReason: "real_device"` and the Node logged "the phone was set up for another capture CA; run `xenon-node android-capture-setup --serial 381103b720057ece` again". Running setup again restored the original hash |

The test app was uninstalled from the phone afterwards; the user CA stays installed, as the
design intends.
