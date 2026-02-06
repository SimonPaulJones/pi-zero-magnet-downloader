# Torrent Manager

Lightweight web UI to manage Transmission torrents on the pi-zero.

## Local development

```bash
npm install
npm run dev
```

Visit http://localhost:80 (or set PORT env var).

## Deploy on pi-zero

1. Copy project to `/home/simon/projects/torrent-manager`.
2. Install dependencies:
   ```bash
   cd /home/simon/projects/torrent-manager
   npm install --production
   ```
3. Create data directories:
   ```bash
   sudo mkdir -p /srv/torrents /var/lib/torrent-manager
   # allow transmission-daemon (user: debian-transmission) to write torrents
   sudo chown -R simon:debian-transmission /srv/torrents
   sudo chmod 2775 /srv/torrents
   sudo chown -R simon:simon /var/lib/torrent-manager
   ```
4. Install service:
   ```bash
   sudo cp /home/simon/projects/torrent-manager/systemd/torrent-manager.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now torrent-manager.service
   ```
5. Ensure Transmission daemon is running:
   ```bash
   sudo systemctl enable --now transmission-daemon
   ```
6. Open http://pi-zero/ (or http://pi-zero.local/) in a browser.

## Notes
- Uses Transmission RPC on port 9091.
- Torrents are stored in `/srv/torrents` by default.
- Completed torrents are automatically stopped to avoid seeding but remain listed until deleted.
- Delete removes the torrent from Transmission but keeps downloaded files on disk.
- Combine with Samba for Download Drive access.
