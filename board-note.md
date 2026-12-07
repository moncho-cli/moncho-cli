# Board note

Written by the agent and attached to the bubble as an asset.

## What the board holds

| Asset | Kind | Bytes | Source |
| --- | --- | --- | --- |
| `coso1.txt` | `text/plain` | 17 | holder |

## How assets work

- An asset is addressed by `uri`; whoever creates it serves it.
- The bytes never travel inside the document — only the URI does.
- `id` and `uri` are required; `kind`, `label`, `source`, `bytes` and `sha256` describe it.
- Assets merge by `id`: an existing id is replaced, a new one is appended.
