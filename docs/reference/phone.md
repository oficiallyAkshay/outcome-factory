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

## Alerts

The phone gets web push alerts with the engine's own keys: no hosted service and no new dependency. The keys are made on this machine at first use and stay in its database. The page subscribes with the public key (`GET /api/push`), saves its subscription with `POST /api/push/subscriptions` and removes it with `DELETE /api/push/subscriptions`; `POST /api/push/test` sends one test alert to each saved phone. Only the logins in `proxy.logins` reach these routes through the phone address.

The engine sends an alert when a new question needs you (several at once are one alert: `2 questions wait`), when it has had no work for 5 minutes, and when it stops. It also sends one alert for each alarm only you can clear (class `owner`, [alarms](alarms.md)): `2 things need you`. Alarms that rise within 10 seconds share one alert, an alarm that rises and clears between two looks is still told, and a paused engine still sends. Each cause is told once: not again after a restart, and again only after it has been clear for 24 hours. A send that no phone accepts is tried again every 5 minutes. Every account spent raises the alarm `capacity` (with the time it ends in its text), and a billing hold raises `billing:<repository>`; the question about the Actions budget or billing is their alert, so none is sent twice. With no phone saved the alarm stays on the board. An answered question sends none. An alert passes through the phone maker's push service, so it holds only its kind, a count and the page to open, never a ticket title, question text or name. The push service's answer that a phone is gone removes its subscription; a failed send is dropped and never holds up a run. To stop alerts, remove the subscriptions.

## API

`GET /api/phone` (the same as `status`), `POST /api/phone/on` with an optional `{ "port": 8443 }`, and `POST /api/phone/off`. A refusal answers `409` with its reason. A build session may not change the address: it gets `403`. See [the API](../api.md#phone-address).

`OF_TAILSCALE` names the Tailscale command when it is not on the path (the Mac app's copy is found by itself).

Back to the [README](../../README.md) · [all commands](./)
