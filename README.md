# Torrent Manager

Lightweight web UI to manage Transmission torrents on the pi-zero.

## Local development

```bash
npm install
npm run dev
```

Visit http://localhost:80 (or set PORT env var).

## Deploy on pi-zero

1. Copy project to `/home/simon/projects/dreamquest/projects/torrent-manager`.
2. Install dependencies:
   ```bash
   cd /home/simon/projects/dreamquest/projects/torrent-manager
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
   sudo cp /home/simon/projects/dreamquest/projects/torrent-manager/systemd/torrent-manager.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now torrent-manager.service
   ```
   Optional config overrides live in `/etc/default/torrent-manager`.
5. Ensure Transmission daemon is running:
   ```bash
   sudo systemctl enable --now transmission-daemon
   ```
6. Open http://dreamquest/ (or http://dreamquest.local/) in a browser.

## Notes
- Uses Transmission RPC on port 9091.
- Torrents are stored in `/srv/torrents` by default.
- Completed torrents are automatically stopped to avoid seeding but remain listed until deleted.
- Delete removes the torrent from Transmission but keeps downloaded files on disk.
- Combine with Samba for Download Drive access (see `../../docs/open-samba-share.md`).

## Downloaded files

The header shows available disk space. Use the file icon next to it to open a simple file manager for the base download folder.

- **Delete** removes the selected downloaded file/folder from disk.
- **Download** streams a `.tar.gz` archive of the selected item.

### Folders (Jellyfin libraries)

Folders are sub-directories of the download folder that work like tags; on the Mac mini each one is a Jellyfin
library (`/media/torrents/<folder>`).

- The chips at the top of the popup filter the list (All, Unsorted, or one folder).
- **+ Folder** adds a folder. If a directory with that name already exists it is adopted, not recreated.
- ✎ renames the folder on disk. Update any Jellyfin library that points at the old path.
- ✕ removes the folder: its contents move back to the base folder (Unsorted) and the empty directory is deleted.
  Nothing downloaded is deleted. It refuses if the base folder already has an item with the same name.
- The dropdown on each item moves it into a folder or back to Unsorted. Items that belong to a Transmission torrent
  are moved through Transmission (`torrent-set-location`) so the torrent keeps track of its files.

Incomplete items are hidden from the popup and can't be moved or deleted from it: anything a Transmission torrent is
still downloading, and any `.part` file (or folder containing one), which also catches partial downloads whose torrent
was removed. The subtitle shows how many are hidden.

The folder list is stored in `state.json` (`folders`). Other directories in the base folder are treated as downloads.

## Torrent search (optional)

The UI includes a search bar above the magnet input. The server exposes `GET /api/search?q=...` and returns the top 5 results sorted by seeders.

To enable search, configure a Torznab-compatible indexer endpoint:

- `TORZNAB_URL` (required): Full Torznab API URL (e.g. your Jackett/Prowlarr Torznab endpoint).
- `TORZNAB_API_KEY` (required): API key for that endpoint.

Recommended (systemd): put these in `/etc/default/torrent-manager` (see `systemd/torrent-manager.default.example`).
- `SEARCH_TIMEOUT_MS` (optional): Request timeout in milliseconds (default `16000`).

If not configured, the search endpoint returns `501` and the UI will show an error message.
