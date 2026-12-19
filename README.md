# doimus-sonos

Sonos multi-room speakers via local UPnP.

## Setup

1. Install via hub: `POST /api/v1/plugins/install` with `"package": "doimushome/doimus-sonos", "source": "github", "native": true`
2. Sonos speakers must be on the same LAN.

## Config

| Field | Type | Description |
|---|---|---|
| `speakerIps` | string | Comma-separated IPs (leave empty for SSDP auto-discovery) |
| `pollInterval` | int | Poll interval in seconds (default: 30) |

## Devices

| Device | Capabilities |
|---|---|
| Speaker | `on`, `volume`, `muted`, `track_name`, `track_artist` |

Based on [homebridge-sonos](https://github.com/nfarina/homebridge-sonos) (ISC).

## License

MIT — see [LICENSE.md](./LICENSE.md).
