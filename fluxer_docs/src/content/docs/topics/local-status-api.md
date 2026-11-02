---
# SPDX-License-Identifier: AGPL-3.0-or-later
title: Local status API
description: Read live voice status from the desktop app in a companion app on the same computer.
---

The Fluxer desktop app can expose a local, read-only feed of your live voice
status. It is meant for companion software running on the same machine, such
as stream deck / Stream Dock plugins, overlays, and LED or mini-screen
controllers. They can use it to show who is in your voice channel and who is
talking right now.

- **Local only.** The API listens on `127.0.0.1` and is never reachable from
  another machine.
- **Off by default.** You turn it on in the desktop app's settings.
- **Token protected.** Every client must present a per-install token.
- **Push based.** Clients get a message the moment anything changes, so there
  is no polling.
- **Read only.** No API call can change your state, send messages or join
  channels.

## Enabling the API

In the desktop app, open **User Settings**, go to the tab named after your
system (**Windows app**, **macOS app** or **Linux app**), and in
the **Companion apps** section turn on **Enable local status API**. The change takes effect immediately; no restart
needed. The section then shows:

- **Connection URL**: the WebSocket address to give your companion app.
- **Access token**: hidden by default. Use the eye icon to reveal it, or
  **Copy** to copy it.
- **Regenerate**: replaces the token. Apps connected with the old token are
  disconnected right away and have to be given the new one.

The API only opens its port while it is enabled. If another program already
uses that port, the section shows a warning; free the port, then turn the
toggle off and on again to retry.

Turning the toggle off disconnects every client immediately and closes the
port.

### Configuring by file

The setting is stored in the desktop `settings.json`, so you can also enable
it there, for example when provisioning machines. Quit Fluxer completely first,
because the app rewrites this file while it runs.

| Platform | Stable                                               | Canary                                                     |
| -------- | ---------------------------------------------------- | ---------------------------------------------------------- |
| Windows  | `%APPDATA%\fluxer\settings.json`                     | `%APPDATA%\fluxercanary\settings.json`                     |
| macOS    | `~/Library/Application Support/fluxer/settings.json` | `~/Library/Application Support/fluxercanary/settings.json` |
| Linux    | `~/.config/fluxer/settings.json`                     | `~/.config/fluxercanary/settings.json`                     |

Portable installs keep this file in the `data/fluxer` folder next to the app.

```json
{
  "status_api": {
    "enabled": true,
    "token": "optional-token-of-at-least-16-characters"
  }
}
```

If `token` is missing or shorter than 16 characters, the app generates a random
one and saves it on the next start.

## Endpoint

| Build       | WebSocket URL                                  | HTTP snapshot                                     |
| ----------- | ---------------------------------------------- | ------------------------------------------------- |
| Stable      | `ws://127.0.0.1:21863/status?token=<token>`    | `GET http://127.0.0.1:21863/status?token=<token>` |
| Canary      | `ws://127.0.0.1:21864/status?token=<token>`    | `GET http://127.0.0.1:21864/status?token=<token>` |
| Development | `ws://127.0.0.1:21865/status?token=<token>`    | `GET http://127.0.0.1:21865/status?token=<token>` |

The settings section always shows the exact URL for the build you are running.

Use the WebSocket for anything live. The HTTP snapshot returns the same data
once and is mainly useful for debugging, for example:

```sh
curl "http://127.0.0.1:21863/status?token=YOUR_TOKEN"
```

### Connection rules

| Response                      | Meaning                                                                        |
| ----------------------------- | ------------------------------------------------------------------------------ |
| `101 Switching Protocols`     | Connected.                                                                     |
| `403 Forbidden`               | Missing or wrong token, or the request came from a website (see below).        |
| `400 Bad Request`             | Not a valid WebSocket (version 13) handshake.                                  |
| `503 Service Unavailable`     | Too many clients. At most 16 can be connected at once.                         |
| Connection refused            | Fluxer isn't running, the API is turned off, or another program holds the port. |

**Origins.** Connections that send an `Origin` header for a website (any
`http://` or `https://` origin other than `localhost`, `127.0.0.1` or `[::1]`)
are always refused, even with a valid token. That way no web page you visit can
read your voice status. Native clients that send no `Origin` header, `file://`
pages, plugin hosts that send `Origin: null`, and pages served from localhost
are all accepted with a valid token.

## Messages

All messages are JSON text frames. Right after connecting, the server sends
`hello` and then a `voice_status` message with the current state.

### `hello`

```json
{
  "type": "hello",
  "version": 1,
  "app": {"version": "0.1.2", "channel": "stable", "platform": "win32"}
}
```

`version` is the protocol version. It goes up only for breaking changes, and
new fields can be added at any time without a bump, so clients should ignore
fields they don't know.

### `voice_status`

Sent once after `hello`, then **every time anything in the status changes**.
Each message carries the complete current state, not a diff, so a client only
needs to keep the latest message. Identical consecutive states are not
re-sent.

```json
{
  "type": "voice_status",
  "data": {
    "connectionState": "connected",
    "connected": true,
    "selfUserId": "1234567890",
    "presenceStatus": "online",
    "selfMute": false,
    "selfDeaf": false,
    "selfVideo": false,
    "selfStream": false,
    "channel": {
      "guildId": "1111111111",
      "guildName": "My Community",
      "channelId": "2222222222",
      "channelName": "General",
      "participants": [
        {
          "userId": "1234567890",
          "username": "charles",
          "displayName": "Charles",
          "avatarUrl": "https://.../avatars/1234567890/abc.webp?size=160",
          "isSelf": true,
          "speaking": true,
          "selfMute": false,
          "selfDeaf": false,
          "serverMute": false,
          "serverDeaf": false,
          "cameraOn": false,
          "streaming": false
        }
      ]
    }
  }
}
```

`data` is `null` when the app has no state to report yet: it is starting up,
the window is reloading, or the renderer crashed. Show a neutral "waiting"
state. A full `voice_status` follows as soon as the app is ready again.

#### Status object

| Field             | Type             | Description                                                                                       |
| ----------------- | ---------------- | ------------------------------------------------------------------------------------------------- |
| `connectionState` | string           | `disconnected`, `connecting`, `connected` or `reconnecting`.                                      |
| `connected`       | boolean          | Shorthand for `connectionState === "connected"`.                                                  |
| `selfUserId`      | string \| null   | Your user ID, or `null` when signed out.                                                          |
| `presenceStatus`  | string \| null   | Your presence: `online`, `idle`, `dnd`, `invisible`, and so on.                                   |
| `selfMute`        | boolean          | You have muted your microphone. This is also reported when you are not in a voice channel.        |
| `selfDeaf`        | boolean          | You have deafened yourself.                                                                       |
| `selfVideo`       | boolean          | Your camera is on.                                                                                |
| `selfStream`      | boolean          | You are screen sharing.                                                                           |
| `channel`         | object \| null   | The voice channel you are in or joining. `null` when `connectionState` is `disconnected`.         |

#### Channel object

| Field          | Type           | Description                                                                 |
| -------------- | -------------- | --------------------------------------------------------------------------- |
| `guildId`      | string \| null | The community (guild) ID, or `null` for a DM or group call.                 |
| `guildName`    | string \| null | Community name, or `null` for calls.                                        |
| `channelId`    | string         | Voice channel or call channel ID.                                           |
| `channelName`  | string \| null | Channel name. Often `null` for DM calls.                                    |
| `participants` | array          | Everyone in the channel, including you. You come first and everyone else is sorted by `displayName`, so the order is stable and suits a fixed grid of keys. |

#### Participant object

A user who joined from several devices appears once. `speaking`, `cameraOn` and
`streaming` are true if any of their devices is doing it.

| Field         | Type           | Description                                                                                         |
| ------------- | -------------- | --------------------------------------------------------------------------------------------------- |
| `userId`      | string         | User ID. Use this as the stable key.                                                                |
| `username`    | string         | Account username (may be empty if the user isn't loaded yet).                                       |
| `displayName` | string         | The name Fluxer shows for this user here: your friend nickname for them, then their community nickname, then their display name, then their username. |
| `avatarUrl`   | string \| null | Absolute URL of a static 160 px avatar, using their community avatar when they have one.            |
| `isSelf`      | boolean        | This is you.                                                                                        |
| `speaking`    | boolean        | Talking right now. Always `false` while the user is muted.                                          |
| `selfMute`    | boolean        | The user muted themselves, or lacks permission to speak in this channel.                            |
| `selfDeaf`    | boolean        | The user deafened themselves.                                                                       |
| `serverMute`  | boolean        | A moderator muted the user.                                                                         |
| `serverDeaf`  | boolean        | A moderator deafened the user.                                                                      |
| `cameraOn`    | boolean        | The user's camera is on.                                                                            |
| `streaming`   | boolean        | The user is screen sharing.                                                                         |

### Client requests

Clients don't need to send anything. One optional request exists:

```json
{"op": "get_voice_status"}
```

The server replies with a `voice_status` message holding the current state.
Unknown requests and invalid JSON are ignored.

## Real-time behaviour

- **Latency.** Changes aren't polled, batched or throttled. A `voice_status`
  message goes out as soon as the change reaches the app's state, with only
  one in-process IPC hop in between, so typically within a millisecond of the
  Fluxer window updating. The speaking indicators on your device change
  together with the green speaking rings in the app.
- **Frequency.** Speaking changes produce a message every time someone starts
  or stops talking, which can be several per second in a busy channel. The
  messages are small, typically under 1 KB for a handful of people. If your
  device has a slow display, coalesce updates on your side, for example by
  only redrawing the latest state on each frame.
- **Speaking end.** "Stopped speaking" is detected by the voice engine. If an
  end-of-speech signal is lost, the app still clears `speaking` after 3
  seconds of silence.

## Keeping the connection healthy

- **Heartbeat.** The server sends a WebSocket ping every 15 seconds. Browser
  WebSockets and standard WebSocket libraries answer pings automatically. A
  client the server hasn't heard from in 45 seconds is disconnected.
- **Slow readers.** If a client stops reading and more than 1 MB of updates
  pile up, the server disconnects it.
- **Reconnect.** The connection closes when Fluxer quits or restarts. Clients
  should reconnect with a backoff (for example 1 s, 2 s, 5 s, then every 10 s)
  and treat the first `voice_status` after reconnecting as the full truth.

## Example client

This works in a browser-style plugin host (Stream Dock, Stream Deck HTML
plugins) and in Node.js 22+:

```js
const TOKEN = 'paste-your-token-here';
const URL = `ws://127.0.0.1:21863/status?token=${TOKEN}`;

let retry = 0;

function connect() {
  const ws = new WebSocket(URL);

  ws.onopen = () => {
    retry = 0;
  };

  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.type !== 'voice_status') return;
    const status = msg.data;
    if (!status) return renderWaiting();
    if (!status.channel) return renderNotInVoice(status);
    for (const p of status.channel.participants) {
      renderParticipant(p.userId, {
        name: p.displayName,
        avatar: p.avatarUrl,
        talking: p.speaking,
        muted: p.selfMute || p.serverMute,
        deafened: p.selfDeaf || p.serverDeaf,
      });
    }
  };

  ws.onclose = () => {
    renderDisconnected();
    const delay = [1000, 2000, 5000][retry] ?? 10000;
    retry += 1;
    setTimeout(connect, delay);
  };
}

connect();
```
