# xenon-tunnel

Lets the phones in your Xenon Appium sessions reach servers on your own network, such as a
staging backend behind your VPN or a server on `localhost` of your CI runner.
Design: `docs/adr/0025-private-network-tunnels.md`.

```bash
pnpm --filter @xenon-device-management/tunnel build
XENON_API_KEY=xk_... node packages/tunnel/dist/cli.js --hub https://hub.example.com \
  --allow staging.corp.example:443 --allow localhost:3000
```

It prints the tunnel's id and stays attached until you stop it (Ctrl-C), reconnecting if the
connection drops. Start your sessions with:

```json
{
  "platformName": "Android",
  "xenon:networkTunnel": "<id>",
  "xenon:networkPorts": [3000]
}
```

- `xenon:networkTunnel` makes the phone use the tunnel as its HTTP proxy. On Android, hosts you
  did not `--allow` are refused on the phone while the session runs; on iOS they go out through
  the lab's network as usual, and only the hosts you allowed go through the tunnel. Either way,
  allow `*:*` to send all of the phone's web traffic through your machine.
- `xenon:networkPorts` (Android only) forwards the phone's `localhost:<port>` to your
  `localhost:<port>`. Each port must be allowed as `localhost:<port>`.
- `"xenon:networkProxy": false` (Android only) forwards ports only.
- On iOS use `"platformName": "iOS"` and `xenon:networkTunnel` only, for example with
  `--allow staging.corp.example:443`.

Rules:

- Only you can attach to, or use, a tunnel you created; your org admins can close it. It expires
  after 24 hours by default (`--expires-in-minutes`, at most 7 days).
- The API key is read from `XENON_API_KEY`, never from the command line.
- The client dials only what `--allow` lists, whatever the Hub asks.
- iPhones: a real iPhone set up once for capture with `xenon-node ios-capture-setup` (ADR-0034)
  gets the proxy through the same port, with no new setup. Ports are not available on iOS:
  `xenon:networkPorts` and `"xenon:networkProxy": false` are refused, because the phone sends
  `localhost` directly. Simulators are refused.
- On iOS a host must be one the phone sends through the Node: the Node needs
  `XENON_IOS_CAPTURE_PRIVATE` on, or private names and addresses never reach it. If the Node is
  down, the phone may fall back to a direct connection and reach a same-named host on the lab
  network.
- Use `--tunnel <id>` to attach to a tunnel you already created.
