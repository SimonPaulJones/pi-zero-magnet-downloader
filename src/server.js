const path = require("path");
const fs = require("fs");
const os = require("os");
const { execFile, spawn } = require("child_process");
const express = require("express");
const Transmission = require("transmission");
const { XMLParser } = require("fast-xml-parser");

const app = express();
const PORT = process.env.PORT || 80;
const DATA_DIR = process.env.TORRENT_DATA_DIR || "/srv/torrents";
const STATE_DIR = process.env.STATE_DIR || "/var/lib/torrent-manager";
const STATE_FILE = path.join(STATE_DIR, "state.json");

const TORZNAB_URL = process.env.TORZNAB_URL || "";
const TORZNAB_API_KEY = process.env.TORZNAB_API_KEY || "";

const SEARCH_TIMEOUT_MS = Number(process.env.SEARCH_TIMEOUT_MS || 16000);

const transmission = new Transmission({
  host: process.env.TRANSMISSION_HOST || "127.0.0.1",
  port: Number(process.env.TRANSMISSION_PORT || 9091),
});

const ensureDir = (dirPath) => {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
};

const removePathRecursive = async (targetPath) => {
  let stat;
  try {
    stat = await fs.promises.lstat(targetPath);
  } catch (error) {
    if (error && error.code === "ENOENT") return;
    throw error;
  }

  if (stat.isDirectory()) {
    const dirents = await fs.promises.readdir(targetPath, { withFileTypes: true });
    await Promise.all(
      dirents.map((dirent) => removePathRecursive(path.join(targetPath, dirent.name)))
    );
    await fs.promises.rmdir(targetPath);
    return;
  }

  await fs.promises.unlink(targetPath);
};

const isValidEntryName = (value) => {
  if (!value || typeof value !== "string") return false;
  const name = value.trim();
  if (!name) return false;
  if (name === "." || name === "..") return false;
  if (name.includes("/") || name.includes("\\")) return false;
  return name === path.basename(name);
};

const resolveWithinDataDir = (entryName) => {
  const base = path.resolve(DATA_DIR);
  const target = path.resolve(path.join(DATA_DIR, entryName));
  if (target === base) {
    throw new Error("Refusing to operate on base directory");
  }
  if (!target.startsWith(base + path.sep)) {
    throw new Error("Invalid path");
  }
  return target;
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

// Folders are sub-directories of DATA_DIR used like tags (e.g. one per
// Jellyfin library). Only directories listed here are treated as folders;
// any other directory in DATA_DIR is an ordinary download.
if (!Array.isArray(state.folders)) {
  state.folders = [];
}

const isValidFolderName = (value) => isValidEntryName(value) && !value.trim().startsWith(".");

const folderDir = (folder) => (folder ? resolveWithinDataDir(folder) : path.resolve(DATA_DIR));

const realpathOrSelf = (targetPath) => {
  try {
    return fs.realpathSync(targetPath);
  } catch (error) {
    return path.resolve(targetPath);
  }
};

const pathExists = async (targetPath) => {
  try {
    await fs.promises.lstat(targetPath);
    return true;
  } catch (error) {
    if (error && error.code === "ENOENT") return false;
    throw error;
  }
};

const httpError = (status, message) => {
  const error = new Error(message);
  error.status = status;
  return error;
};

// Reads a ?folder= query value: "" means the base folder, anything else must
// be a registered folder.
const folderFromQuery = (req) => {
  const raw = Array.isArray(req.query.folder) ? req.query.folder[0] : req.query.folder;
  const folder = String(raw || "").trim();
  if (folder && !state.folders.includes(folder)) {
    throw httpError(404, "Unknown folder");
  }
  return folder;
};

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

const startTorrent = (id) => new Promise((resolve, reject) => {
  transmission.start(id, (err) => {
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

const setTorrentLocation = (ids, location, move) => new Promise((resolve, reject) => {
  transmission.move(ids, location, move, (err) => {
    if (err) {
      reject(err);
      return;
    }
    resolve();
  });
});

// Transmission keeps its own record of where each torrent's data lives, so a
// download that belongs to a torrent must be moved through Transmission or the
// torrent loses its files. With rename-partial-files on, an unfinished
// single-file torrent is on disk as "<name>.part".
const findTorrentForEntry = (torrents, name, dir) => {
  const realDir = realpathOrSelf(dir);
  return torrents.find(
    (torrent) =>
      torrent.downloadDir &&
      (torrent.name === name || `${torrent.name}.part` === name) &&
      realpathOrSelf(torrent.downloadDir) === realDir
  );
};

const waitForPath = async (targetPath, timeoutMs) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pathExists(targetPath)) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return pathExists(targetPath);
};

const moveEntry = async (name, fromFolder, toFolder, torrents) => {
  const fromDir = folderDir(fromFolder);
  const toDir = folderDir(toFolder);
  const source = path.join(fromDir, name);
  const target = path.join(toDir, name);

  if (fromDir === toDir) return;
  if (!(await pathExists(source))) throw httpError(404, `'${name}' not found`);
  if (await pathExists(target)) {
    throw httpError(409, `'${name}' already exists in ${toFolder || "the base folder"}`);
  }

  const torrent = findTorrentForEntry(torrents, name, fromDir);
  if (torrent) {
    await setTorrentLocation(torrent.id, toDir, true);
    if (!(await waitForPath(target, 10_000))) {
      throw httpError(500, `Transmission did not move '${name}' in time`);
    }
    return;
  }

  await fs.promises.rename(source, target);
};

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

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  removeNSPrefix: false,
});

const toArray = (value) => {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
};

const parseTorznabItems = (xmlText) => {
  const parsed = xmlParser.parse(String(xmlText || ""));
  const channel = parsed && parsed.rss && parsed.rss.channel;
  const items = channel ? toArray(channel.item) : [];

  return items
    .map((item) => {
      const attrs = toArray(item["torznab:attr"]);
      const attrMap = new Map(
        attrs
          .map((attr) => {
            const name = attr && attr["@_name"];
            const value = attr && attr["@_value"];
            if (!name) return null;
            return [String(name).toLowerCase(), value];
          })
          .filter(Boolean)
      );

      const seedersRaw = attrMap.get("seeders");
      const seeders = Number(seedersRaw || 0);

      const magnetAttr = attrMap.get("magneturl") || attrMap.get("magnet");
      const enclosureUrl = item && item.enclosure && item.enclosure["@_url"];
      const candidateMagnet = magnetAttr || enclosureUrl || item.link || "";
      const magnetLink = String(candidateMagnet || "").startsWith("magnet:")
        ? String(candidateMagnet)
        : "";

      const sizeRaw =
        (item && item.size) ||
        (item && item.enclosure && item.enclosure["@_length"]) ||
        attrMap.get("size") ||
        0;
      const sizeBytes = Number(sizeRaw || 0);

      return {
        title: String(item && item.title ? item.title : ""),
        seeders,
        sizeBytes,
        magnetLink,
      };
    })
    .filter((result) => result.title && result.magnetLink);
};

const torznabSearch = async (query) => {
  if (!TORZNAB_URL || !TORZNAB_API_KEY) {
    const error = new Error("Search is not configured");
    error.code = "SEARCH_NOT_CONFIGURED";
    throw error;
  }

  const url = new URL(TORZNAB_URL);
  url.searchParams.set("t", "search");
  url.searchParams.set("q", query);
  url.searchParams.set("apikey", TORZNAB_API_KEY);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/xml,text/xml,*/*" },
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(`Indexer response ${response.status}`);
    }

    const xmlText = await response.text();
    return parseTorznabItems(xmlText);
  } finally {
    clearTimeout(timeout);
  }
};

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
        statusCode: torrent.status,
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

app.post("/api/torrents/:id/start", async (req, res) => {
  const id = Number(req.params.id);
  if (!id) {
    res.status(400).json({ error: "Invalid torrent id" });
    return;
  }

  try {
    const torrents = await fetchTorrents();
    const torrent = torrents.find((item) => item.id === id);
    if (!torrent || !torrent.hashString || !state.knownHashes.includes(torrent.hashString)) {
      res.status(404).json({ error: "Torrent not found" });
      return;
    }

    await startTorrent(id);
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: "Failed to start torrent", details: error.message });
  }
});

app.post("/api/torrents/:id/pause", async (req, res) => {
  const id = Number(req.params.id);
  if (!id) {
    res.status(400).json({ error: "Invalid torrent id" });
    return;
  }

  try {
    const torrents = await fetchTorrents();
    const torrent = torrents.find((item) => item.id === id);
    if (!torrent || !torrent.hashString || !state.knownHashes.includes(torrent.hashString)) {
      res.status(404).json({ error: "Torrent not found" });
      return;
    }

    await stopTorrent(id);
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: "Failed to pause torrent", details: error.message });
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

// With rename-partial-files on, Transmission names unfinished files
// "<name>.part", so a .part file anywhere inside an entry means it is still
// downloading or was abandoned part-way.
const containsPartFile = async (dirPath, depth = 0) => {
  if (depth > 8) return false;
  let dirents;
  try {
    dirents = await fs.promises.readdir(dirPath, { withFileTypes: true });
  } catch (error) {
    return false;
  }
  for (const dirent of dirents) {
    if (dirent.isFile() && dirent.name.endsWith(".part")) return true;
  }
  for (const dirent of dirents) {
    if (dirent.isDirectory() && (await containsPartFile(path.join(dirPath, dirent.name), depth + 1))) return true;
  }
  return false;
};

// Incomplete = a torrent that hasn't finished, or partial files left behind.
// These are hidden in the file manager and can't be moved or deleted there.
const isIncompleteEntry = async (name, folder, torrents) => {
  if (name.endsWith(".part")) return true;
  const dir = folderDir(folder);
  const torrent = findTorrentForEntry(torrents, name, dir);
  if (torrent && Number(torrent.percentDone) < 1) return true;
  return containsPartFile(path.join(dir, name));
};

// The file list should still work if Transmission is down; partial files are
// then still caught by the .part check.
const fetchTorrentsOrEmpty = () => fetchTorrents().catch(() => []);

const listEntries = async (folder) => {
  const dir = folderDir(folder);
  let dirents;
  try {
    dirents = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (folder && error && error.code === "ENOENT") return [];
    throw error;
  }

  return Promise.all(
    dirents
      .filter((dirent) => dirent && dirent.name && !dirent.name.startsWith("."))
      .filter((dirent) => folder || !(dirent.isDirectory() && state.folders.includes(dirent.name)))
      .map(async (dirent) => {
        const stat = await fs.promises.lstat(path.join(dir, dirent.name));

        let type = "other";
        if (dirent.isDirectory()) type = "directory";
        else if (dirent.isFile()) type = "file";
        else if (dirent.isSymbolicLink()) type = "symlink";

        return {
          name: dirent.name,
          folder,
          type,
          mtimeMs: stat.mtimeMs,
          sizeBytes: dirent.isFile() ? stat.size : undefined,
        };
      })
  );
};

const listFolders = async () =>
  Promise.all(
    state.folders.map(async (name) => ({
      name,
      count: (await listEntries(name)).length,
    }))
  );

app.get("/api/downloads", async (req, res) => {
  try {
    const lists = await Promise.all(["", ...state.folders].map((folder) => listEntries(folder)));
    const torrents = await fetchTorrentsOrEmpty();
    const incomplete = await Promise.all(
      lists.flat().map((item) => isIncompleteEntry(item.name, item.folder, torrents))
    );
    const all = lists.flat();
    const items = all.filter((item, index) => !incomplete[index]);
    const hiddenCount = all.length - items.length;

    items.sort((a, b) => {
      const diff = Number(b.mtimeMs || 0) - Number(a.mtimeMs || 0);
      if (diff) return diff;
      return String(a.name).localeCompare(String(b.name));
    });

    const folders = state.folders.map((name) => ({
      name,
      count: items.filter((item) => item.folder === name).length,
    }));

    res.json({ ok: true, baseDir: DATA_DIR, folders, items, hiddenCount });
  } catch (error) {
    res.status(500).json({ ok: false, error: "Failed to list downloads", details: error.message });
  }
});

app.post("/api/downloads/move", async (req, res) => {
  const name = String((req.body && req.body.name) || "");
  const from = String((req.body && req.body.from) || "").trim();
  const to = String((req.body && req.body.to) || "").trim();

  if (!isValidEntryName(name)) {
    res.status(400).json({ ok: false, error: "Invalid name" });
    return;
  }
  if ((from && !state.folders.includes(from)) || (to && !state.folders.includes(to))) {
    res.status(404).json({ ok: false, error: "Unknown folder" });
    return;
  }

  try {
    if (to) ensureDir(folderDir(to));
    const torrents = await fetchTorrents();
    if (await isIncompleteEntry(name, from, torrents)) {
      res.status(409).json({ ok: false, error: `'${name}' is still downloading or incomplete` });
      return;
    }
    await moveEntry(name, from, to, torrents);
    res.json({ ok: true });
  } catch (error) {
    res.status(error.status || 500).json({ ok: false, error: error.status ? error.message : "Failed to move item", details: error.message });
  }
});

app.get("/api/folders", async (req, res) => {
  try {
    res.json({ ok: true, folders: await listFolders() });
  } catch (error) {
    res.status(500).json({ ok: false, error: "Failed to list folders", details: error.message });
  }
});

// Adding a folder that already exists on disk adopts it as a folder.
app.post("/api/folders", async (req, res) => {
  const name = String((req.body && req.body.name) || "").trim();
  if (!isValidFolderName(name)) {
    res.status(400).json({ ok: false, error: "Invalid folder name" });
    return;
  }
  if (state.folders.includes(name)) {
    res.status(409).json({ ok: false, error: "Folder already exists" });
    return;
  }

  try {
    const dir = folderDir(name);
    if (await pathExists(dir)) {
      const stat = await fs.promises.lstat(dir);
      if (!stat.isDirectory()) {
        res.status(409).json({ ok: false, error: `A file called '${name}' already exists` });
        return;
      }
    } else {
      await fs.promises.mkdir(dir);
    }

    state.folders.push(name);
    state.folders.sort((a, b) => a.localeCompare(b));
    saveState(state);
    res.status(201).json({ ok: true, folders: await listFolders() });
  } catch (error) {
    res.status(500).json({ ok: false, error: "Failed to add folder", details: error.message });
  }
});

app.patch("/api/folders/:name", async (req, res) => {
  const name = String(req.params.name || "");
  const newName = String((req.body && req.body.name) || "").trim();

  if (!state.folders.includes(name)) {
    res.status(404).json({ ok: false, error: "Unknown folder" });
    return;
  }
  if (!isValidFolderName(newName)) {
    res.status(400).json({ ok: false, error: "Invalid folder name" });
    return;
  }
  if (newName === name) {
    res.json({ ok: true, folders: await listFolders() });
    return;
  }

  try {
    const oldDir = folderDir(name);
    const newDir = folderDir(newName);
    if (state.folders.includes(newName) || (await pathExists(newDir))) {
      res.status(409).json({ ok: false, error: `'${newName}' already exists` });
      return;
    }

    // Torrents whose data is inside the folder need their location updated
    // (without moving data) once the directory itself has been renamed.
    const torrents = await fetchTorrents();
    const realOld = realpathOrSelf(oldDir);
    const affected = torrents
      .filter((torrent) => torrent.downloadDir && realpathOrSelf(torrent.downloadDir) === realOld)
      .map((torrent) => torrent.id);

    ensureDir(oldDir);
    await fs.promises.rename(oldDir, newDir);
    if (affected.length) {
      await setTorrentLocation(affected, newDir, false);
    }

    state.folders = state.folders.map((folder) => (folder === name ? newName : folder));
    state.folders.sort((a, b) => a.localeCompare(b));
    saveState(state);
    res.json({ ok: true, folders: await listFolders() });
  } catch (error) {
    res.status(500).json({ ok: false, error: "Failed to rename folder", details: error.message });
  }
});

// Removing a folder moves everything in it back to the base folder, then
// deletes the (now empty) directory. Nothing downloaded is deleted.
app.delete("/api/folders/:name", async (req, res) => {
  const name = String(req.params.name || "");
  if (!state.folders.includes(name)) {
    res.status(404).json({ ok: false, error: "Unknown folder" });
    return;
  }

  try {
    const entries = await listEntries(name);
    const clashes = [];
    for (const entry of entries) {
      if (await pathExists(path.join(folderDir(""), entry.name))) clashes.push(entry.name);
    }
    if (clashes.length) {
      res.status(409).json({
        ok: false,
        error: `Can't remove: the base folder already has ${clashes.map((clash) => `'${clash}'`).join(", ")}`,
      });
      return;
    }

    const torrents = await fetchTorrents();
    for (const entry of entries) {
      await moveEntry(entry.name, name, "", torrents);
    }

    const dir = folderDir(name);
    await fs.promises.rm(path.join(dir, ".DS_Store"), { force: true });
    try {
      await fs.promises.rmdir(dir);
    } catch (error) {
      if (!error || error.code !== "ENOENT") throw error;
    }

    state.folders = state.folders.filter((folder) => folder !== name);
    saveState(state);
    res.json({ ok: true, folders: await listFolders() });
  } catch (error) {
    res.status(error.status || 500).json({ ok: false, error: error.status ? error.message : "Failed to remove folder", details: error.message });
  }
});

app.delete("/api/downloads/:name", async (req, res) => {
  const name = String(req.params.name || "");
  if (!isValidEntryName(name)) {
    res.status(400).json({ ok: false, error: "Invalid name" });
    return;
  }

  try {
    const folder = folderFromQuery(req);
    const target = folder ? path.join(folderDir(folder), name) : resolveWithinDataDir(name);
    if (!folder && state.folders.includes(name)) {
      res.status(400).json({ ok: false, error: "Remove folders from the folder list instead" });
      return;
    }
    let stat;
    try {
      stat = await fs.promises.lstat(target);
    } catch (error) {
      if (error && error.code === "ENOENT") {
        res.status(404).json({ ok: false, error: "Not found" });
        return;
      }
      throw error;
    }
    if (await isIncompleteEntry(name, folder, await fetchTorrentsOrEmpty())) {
      res.status(409).json({ ok: false, error: `'${name}' is still downloading or incomplete` });
      return;
    }
    await removePathRecursive(target);
    res.json({ ok: true });
  } catch (error) {
    res.status(error.status || 500).json({ ok: false, error: error.status ? error.message : "Failed to delete item", details: error.message });
  }
});

app.get("/api/downloads/:name/download", async (req, res) => {
  const name = String(req.params.name || "");
  if (!isValidEntryName(name)) {
    res.status(400).json({ ok: false, error: "Invalid name" });
    return;
  }

  try {
    const folder = folderFromQuery(req);
    const baseDir = folderDir(folder);
    const target = folder ? path.join(baseDir, name) : resolveWithinDataDir(name);
    let stat;
    try {
      stat = await fs.promises.lstat(target);
    } catch (error) {
      if (error && error.code === "ENOENT") {
        res.status(404).json({ ok: false, error: "Not found" });
        return;
      }
      throw error;
    }

    const downloadName = `${name}.tar.gz`;
    res.setHeader("Content-Type", "application/gzip");
    res.setHeader("Content-Disposition", `attachment; filename="${downloadName.replace(/\"/g, "")}"`);

    const args = stat && stat.isDirectory()
      ? ["-czf", "-", "-C", target, "."]
      : ["-czf", "-", "-C", baseDir, name];

    const tarProc = spawn("tar", args, { stdio: ["ignore", "pipe", "pipe"] });

    req.on("close", () => {
      tarProc.kill("SIGTERM");
    });

    let stderr = "";
    tarProc.stderr.on("data", (chunk) => {
      stderr += String(chunk || "");
      if (stderr.length > 4096) stderr = stderr.slice(-4096);
    });

    tarProc.on("error", (error) => {
      if (!res.headersSent) {
        res.status(500).json({ ok: false, error: "Failed to run tar", details: error.message });
        return;
      }
      res.end();
    });

    tarProc.on("close", (code) => {
      if (code === 0) return;
      if (!res.headersSent) {
        res.status(500).json({ ok: false, error: "Failed to create archive", details: stderr.trim() || `tar exited ${code}` });
        return;
      }
      res.end();
    });

    tarProc.stdout.pipe(res);
  } catch (error) {
    res.status(error.status || 500).json({ ok: false, error: error.status ? error.message : "Failed to download archive", details: error.message });
  }
});

app.get("/api/search", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q) {
    res.status(400).json({ error: "q is required" });
    return;
  }

  const offsetRaw = Array.isArray(req.query.offset) ? req.query.offset[0] : req.query.offset;
  const limitRaw = Array.isArray(req.query.limit) ? req.query.limit[0] : req.query.limit;

  const offsetParsed = Number(offsetRaw ?? 0);
  const limitParsed = Number(limitRaw ?? 5);

  const offset = Number.isFinite(offsetParsed) ? Math.max(0, Math.floor(offsetParsed)) : 0;
  const limit = Number.isFinite(limitParsed) ? Math.max(1, Math.min(20, Math.floor(limitParsed))) : 5;

  try {
    const results = await torznabSearch(q);
    const sorted = results
      .sort((a, b) => (b.seeders || 0) - (a.seeders || 0))
      .filter(Boolean);

    const total = sorted.length;
    const page = sorted.slice(offset, offset + limit);

    res.json({
      results: page,
      offset,
      limit,
      total,
      hasPrev: offset > 0,
      hasNext: offset + limit < total,
    });
  } catch (error) {
    if (error && error.code === "SEARCH_NOT_CONFIGURED") {
      res.status(501).json({ error: "Search is not configured. Set TORZNAB_URL and TORZNAB_API_KEY." });
      return;
    }

    const message = error && error.name === "AbortError" ? "Search request timed out" : "Search failed";
    res.status(500).json({ error: message, details: error.message });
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
