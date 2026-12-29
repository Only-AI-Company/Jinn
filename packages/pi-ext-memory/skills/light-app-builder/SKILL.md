---
name: jinn-light-app-builder
description: Build and edit Jinn light apps — small local apps under ~/.jinn/apps/<app-id>/ that Jinn serves or runs on 127.0.0.1 and opens in its built-in browser.
---

# Building a light app

A light app is one folder under `~/.jinn/apps/` with an `app.json`. Jinn lists every folder that has
one, starts it on demand, and shows it in the built-in browser. Keep it small and self-contained.

## Folder shape

```
~/.jinn/apps/<app-id>/
  app.json          # required; the only thing that makes the folder a light app
  index.html        # static kind: the page served at /
  data/             # anything the app writes (create it; do not write elsewhere)
  server.py         # service kind: the program Jinn runs
```

`<app-id>` must match `/^[a-z0-9][a-z0-9-]{0,48}$/` and must equal `app.json`'s `id`.
Use lowercase letters, digits and hyphens; no spaces, no underscores, no capitals.

## app.json

```json
{
  "schemaVersion": 1,
  "id": "weather-board",
  "name": "天气看板",
  "description": "一个只看本地天气的静态小页面。",
  "kind": "static",
  "entry": "index.html"
}
```

Fields:

| field | required | meaning |
| --- | --- | --- |
| `schemaVersion` | yes | always `1` |
| `id` | yes | same as the folder name, `[a-z0-9][a-z0-9-]*` |
| `name` | yes | what the person sees |
| `description` | yes | one line under the name |
| `kind` | yes | `static` or `service` |
| `icon` | no | one short emoji or character |
| `entry` | static only | file served at `/`; defaults to `index.html` |
| `command` | service only | program to run, e.g. `python3` |
| `args` | service only | argument list; `{{port}}` is replaced with the assigned port |
| `healthPath` | service only | polled until ready; defaults to `/health` |
| `startupTimeoutMs` | service only | readiness deadline; defaults to `15000` |

Anything invalid (wrong id, id not matching the folder, bad JSON, missing `command`) shows the app as
an error in the page with the reason. It never breaks the rest of the list.

## Static apps

Ship plain files. Jinn serves the folder read-only on `127.0.0.1` at an assigned port. No server code.

- `/` serves `entry` (default `index.html`).
- `.html`, `.js`, `.css`, `.json`, `.svg`, `.png` get their usual content types.
- Requests cannot leave the folder: `..` and symlinks that point outside are refused.

Keep it a single page or a few files; no build step is needed. If the page needs data, fetch it from
a `service` app rather than hard-coding secrets.

## Service apps

For anything dynamic. `command` + `args` run inside the macOS Seatbelt sandbox with the app folder as
the only writable directory; the host also injects:

- `HOST=127.0.0.1`
- `PORT=<assigned port>` (also available as `{{port}}` in `args`)

The program must listen on `127.0.0.1:$PORT` and answer `GET <healthPath>` with 2xx/3xx once ready.
Until that succeeds the app stays `starting`; after `startupTimeoutMs` it is marked `error` with the
captured output.

Example `app.json`:

```json
{
  "schemaVersion": 1,
  "id": "notes-service",
  "name": "本地笔记",
  "description": "读取 data/notes.json 的本地小服务。",
  "kind": "service",
  "command": "python3",
  "args": ["server.py"],
  "healthPath": "/health"
}
```

Example `server.py` (standard library only):

```python
import json, os
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

ROOT = Path(__file__).parent
DATA = ROOT / "data"
DATA.mkdir(exist_ok=True)
NOTES = DATA / "notes.json"

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/health":
            self.send_response(200); self.end_headers(); self.wfile.write(b"ok"); return
        notes = json.loads(NOTES.read_text()) if NOTES.exists() else []
        body = json.dumps(notes).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers(); self.wfile.write(body)

HTTPServer(("127.0.0.1", int(os.environ["PORT"])), Handler).serve_forever()
```

Node works the same way: `command: "node"`, `args: ["server.mjs"]`, read `process.env.PORT`.

## Rules of thumb

- Bind `127.0.0.1` only. Never `0.0.0.0`, never a public URL.
- Store state under `data/` inside the app folder. Nothing else is writable.
- No secrets in `app.json` or checked-in files; ask the person to keep credentials out of light apps.
- Prefer the standard library and the platform over adding dependencies.
- Keep the app page small. Put long-lived logic in a `service`; put display in a `static` app.
- After editing, stop and restart the app from the apps page so the change is picked up.
- A static file change is visible on reload; a service command change needs a restart.
