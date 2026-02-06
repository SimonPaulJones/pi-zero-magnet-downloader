const path = require("path");
const fs = require("fs");
const os = require("os");
const { execFile } = require("child_process");
const express = require("express");
const Transmission = require("transmission");

const app = express();
const PORT = process.env.PORT || 80;
const DATA_DIR = process.env.TORRENT_DATA_DIR || "/srv/torrents";
const STATE_DIR = process.env.STATE_DIR || "/var/lib/torrent-manager";
const STATE_FILE = path.join(STATE_DIR, "state.json");

const transmission = new Transmission({
  host: process.env.TRANSMISSION_HOST || "127.0.0.1",
  port: Number(process.env.TRANSMISSION_PORT || 9091),
});

const ensureDir = (dirPath) => {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
};

ensureDir(DATA_DIR);
ensureDir(STATE_DIR);

app.use(express.json());
app.use(express.static(path.join(__dirname, "..", "public")));

const loadState = () => {
  try {
    const raw = fs.readFileSync(STATE_FILE, "utf8");
    return JSON.parse(raw);
  } catch (error) {
    return { knownHashes: [] };
  }
};

const saveState = (state) => {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
};

const state = loadState();

if (!Array.isArray(state.knownHashes)) {
  state.knownHashes = [];
}

const toStatus = (torrent) => {
  const statusMap = {
    0: "Stopped",
    1: "Queued to verify",
    2: "Verifying",
    3: "Queued to download",
    4: "Downloading",
    5: "Queued to seed",
    6: "Seeding",
  };
  return statusMap[torrent.status] || "Unknown";
};

const fetchTorrents = () => new Promise((resolve, reject) => {
  transmission.get((err, result) => {
    if (err) {
      reject(err);
      return;
    }

    const torrents = result.torrents || [];
    resolve(torrents);
  });
});

const removeTorrent = (id) => new Promise((resolve, reject) => {
  transmission.remove(id, false, (err) => {
    if (err) {
      reject(err);
      return;
    }
    resolve();
  });
});

const stopTorrent = (id) => new Promise((resolve, reject) => {
  transmission.stop(id, (err) => {
    if (err) {
      reject(err);
      return;
    }
    resolve();
  });
});

const addTorrent = (magnetLink) => new Promise((resolve, reject) => {
  transmission.addUrl(
    magnetLink,
    {
      "download-dir": DATA_DIR,
      paused: false,
    },
    (err, result) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(result);
    }
  );
});

const updateStateFromTorrents = async () => {
  const torrents = await fetchTorrents();
  const hashes = torrents.map((torrent) => torrent.hashString).filter(Boolean);
  state.knownHashes = Array.from(new Set([...state.knownHashes, ...hashes]));
  saveState(state);
};

const stopCompletedTorrents = async () => {
  const torrents = await fetchTorrents();
  const completed = torrents.filter(
    (torrent) => torrent.percentDone === 1 && (torrent.status === 5 || torrent.status === 6)
  );
  await Promise.all(completed.map((torrent) => stopTorrent(torrent.id)));
};

const getDiskStats = (directoryPath) =>
  new Promise((resolve, reject) => {
    execFile("df", ["-kP", directoryPath], (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }

      const lines = String(stdout).trim().split("\n");
      if (lines.length < 2) {
        reject(new Error("Unexpected df output"));
        return;
      }

      const fields = lines[1].trim().split(/\s+/);
      // Filesystem 1024-blocks Used Available Capacity Mounted on
      if (fields.length < 6) {
        reject(new Error("Unexpected df output fields"));
        return;
      }

      const totalKiB = Number(fields[1]);
      const usedKiB = Number(fields[2]);
      const availableKiB = Number(fields[3]);
      const mountPoint = fields.slice(5).join(" ");

      resolve({
        directory: directoryPath,
        mountPoint,
        totalBytes: totalKiB * 1024,
        usedBytes: usedKiB * 1024,
        availableBytes: availableKiB * 1024,
      });
    });
  });

app.get("/api/torrents", async (req, res) => {
  try {
    const torrents = await fetchTorrents();
    const knownSet = new Set(state.knownHashes);
    const response = torrents
      .filter((torrent) => knownSet.has(torrent.hashString))
      .map((torrent) => ({
        id: torrent.id,
        hash: torrent.hashString,
        name: torrent.name,
        status: toStatus(torrent),
        percentDone: torrent.percentDone,
        rateDownload: torrent.rateDownload,
        rateUpload: torrent.rateUpload,
        sizeWhenDone: torrent.sizeWhenDone,
        totalSize: torrent.totalSize,
        eta: torrent.eta,
      }));

    res.json({ torrents: response });
  } catch (error) {
    res.status(500).json({ error: "Failed to fetch torrents", details: error.message });
  }
});

app.post("/api/torrents", async (req, res) => {
  const { magnetLink } = req.body;
  if (!magnetLink || typeof magnetLink !== "string") {
    res.status(400).json({ error: "magnetLink is required" });
    return;
  }

  try {
    const result = await addTorrent(magnetLink);
    const added = result && (result["torrent-added"] || result["torrent-duplicate"]);
    if (added && added.hashString) {
      state.knownHashes = Array.from(new Set([...state.knownHashes, added.hashString]));
      saveState(state);
    } else {
      await updateStateFromTorrents();
    }
    await stopCompletedTorrents();
    res.status(201).json({ result });
  } catch (error) {
    res.status(500).json({ error: "Failed to add torrent", details: error.message });
  }
});

app.delete("/api/torrents/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!id) {
    res.status(400).json({ error: "Invalid torrent id" });
    return;
  }

  try {
    const torrents = await fetchTorrents();
    const torrent = torrents.find((item) => item.id === id);
    await removeTorrent(id);
    if (torrent && torrent.hashString) {
      state.knownHashes = state.knownHashes.filter((hash) => hash !== torrent.hashString);
    }
    saveState(state);
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: "Failed to remove torrent", details: error.message });
  }
});

app.get("/api/health", (req, res) => {
  res.json({ ok: true, hostname: os.hostname() });
});

app.get("/api/disk", async (req, res) => {
  try {
    const stats = await getDiskStats(DATA_DIR);
    res.json({ ok: true, ...stats });
  } catch (error) {
    res.status(500).json({ ok: false, error: "Failed to read disk stats", details: error.message });
  }
});

const start = async () => {
  try {
    await updateStateFromTorrents();
    await stopCompletedTorrents();

    setInterval(() => {
      stopCompletedTorrents().catch((error) => {
        console.warn("Failed stopping completed torrents", error.message);
      });
    }, 30_000);

    app.listen(PORT, () => {
      console.log(`Torrent manager listening on port ${PORT}`);
    });
  } catch (error) {
    console.error("Failed to start server", error);
    process.exit(1);
  }
};

start();
