# phone

```bash
outcome-factory phone on [--https <port>] [--config <file>]
outcome-factory phone off [--config <file>]
outcome-factory phone status [--json] [--config <file>]
```

The phone address is the engine's page and API on an https address that only your own private network reaches. It uses [Tailscale](https://tailscale.com) Serve: no hosted server, no account of ours and no open port, and it works over the internet. Funnel, the public kind of address, is never used.

## Turn it on

You need Tailscale installed and signed in on this machine, and on your phone. Then run `outcome-factory phone on`.

It opens the address on an https port of its own (8443, else 10000, else 443: the first one that holds no entry and has no Funnel; `--https` asks for one), writes the address and your login to the settings (`proxy.origin`, `proxy.logins` and `proxy.phone`), and prints the address. Restart the engine so it takes the setting (`proxy` is read at start). With no Tailscale, or signed out, it says which one step is missing and changes nothing.

`phone on` refuses a port that Funnel has open, and a port that holds a Serve entry it did not make.

## Who can reach it

Only the logins in `proxy.logins`. `phone on` adds the login of the person whose Tailscale runs on this machine. Tailscale itself vouches for the login on every request through Serve; any other login, and any request that Funnel marks as public, gets `403` ([API](../api.md#private-network-proxy)). To let a second person in, add their login to `proxy.logins` by hand. Requests from this machine work as before.

## Turn it off

`outcome-factory phone off` removes only what `phone on` made: its Serve entry, `proxy.origin`, `proxy.phone` and the login it added (a login that was already in the list stays). Entries of other services, Serve or Funnel, are never changed or removed. A port that now holds an entry `phone on` did not make is left alone. Restart the engine to take the setting.

## Status

`phone status` says whether the address is open and what it is, who is allowed, and whether anything makes the engine public. It exits 1 when a step is missing or when Funnel reaches the engine. When Funnel is on for an entry that points at the engine, the first line says so (`PUBLIC: ...`), whoever made the entry; turn it off with `tailscale funnel --https=<port> off`. While the engine runs, it checks every 5 minutes and raises the alarm `engine:phone-public` that names the Funnel port; the next check without Funnel clears it. A machine with no Tailscale raises nothing.

## API

`GET /api/phone` (the same as `status`), `POST /api/phone/on` with an optional `{ "port": 8443 }`, and `POST /api/phone/off`. A refusal answers `409` with its reason. A build session may not change the address: it gets `403`. See [the API](../api.md#phone-address).

`OF_TAILSCALE` names the Tailscale command when it is not on the path (the Mac app's copy is found by itself).

Back to the [README](../../README.md) · [all commands](./)
