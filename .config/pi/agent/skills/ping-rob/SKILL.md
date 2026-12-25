---
name: ping-rob
description: Send a push notification to Rob via ntfy. Use when Rob asks to be pinged, notified, or alerted when a task finishes, fails, or needs attention.
---

# Ping Rob

Send a notification to Rob with:

```bash
curl https://ntfy.rob-3.dev/general -d ""
```

To include a message in the notification body, pass it with `-d`:

```bash
curl https://ntfy.rob-3.dev/general -d "Build finished successfully"
```

Keep messages short and include the relevant status or result. Run the command with a reasonable timeout; if it fails, report the failure instead of silently retrying.
