# Keep the WhatsApp session across Render restarts

The Baileys authentication files must be stored on a Render Persistent Disk. A normal Render service filesystem is temporary and can be replaced during deploys/restarts. **Render Persistent Disks require a paid web service; Free web services do not support them.**

## Configure the Render service

1. Open the **myListener** Web Service in the Render Dashboard.
2. Confirm the service is on a paid plan, then open **Disks** and add a persistent disk.
3. Set the mount path to `/var/data`. Choose a size appropriate for the service (the auth files are small).
4. Under **Environment**, add `RENDER_DISK_PATH` with value `/var/data`.
5. Save the changes and deploy/restart the service.

The server now stores Baileys credentials in `/var/data/baileys_auth`. You can alternatively set `BAILEYS_AUTH_DIR` to an absolute directory path; it takes precedence over `RENDER_DISK_PATH`.

## First start after configuring the disk

If the old session was stored only on Render's temporary filesystem, it cannot be recovered after that filesystem has been replaced. Open the app, scan the WhatsApp QR code once, and Baileys will write the new credentials to the persistent disk. Later deploys and restarts should reuse that session.

## Important

- Do not delete `/var/data/baileys_auth` unless you intentionally want to unlink WhatsApp and scan a new QR code.
- The app's **Disconnect** action intentionally logs out and clears the saved session. Use it only when you want to unlink the device.
- Keep the persistent disk attached to the same Render service. Persistent disks are service-specific.
- The `.gitignore` excludes `baileys_auth`; never commit WhatsApp credential files to GitHub.
