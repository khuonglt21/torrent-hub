const http = require("http");
const https = require("https");
const url = require("url");
const fs = require("fs");
const path = require("path");
const os = require("os");

// ─── WebTorrent (lazy-loaded ESM; require() fails on webtorrent ≥2 — pure ESM + TLA) ──
let WebTorrentCtor = null;
let webtorrentImportPromise = null;
let wtClient = null;

async function getWT() {
  if (!WebTorrentCtor) {
    if (!webtorrentImportPromise) {
      webtorrentImportPromise = import("webtorrent").then((m) => {
        const WT = m.default;
        if (!WT) throw new Error("webtorrent: không có default export");
        WebTorrentCtor = WT;
        return WT;
      });
    }
    try {
      await webtorrentImportPromise;
    } catch (e) {
      const hint =
        e.code === "ERR_MODULE_NOT_FOUND" || /Cannot find module/i.test(e.message)
          ? " Chạy: npm install webtorrent"
          : "";
      throw new Error(`Không tải được webtorrent:${hint} (${e.message})`);
    }
  }
  if (!wtClient) wtClient = new WebTorrentCtor();
  return wtClient;
}

// downloads map: id -> { torrent, savePath, addedAt }
const downloads = new Map();
let dlCounter = 0;

const PORT = 3000;

// ─── Helpers ────────────────────────────────────────────────────────────────

function fetch(reqUrl, opts = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(reqUrl);
    const lib = parsed.protocol === "https:" ? https : http;
    const options = {
      hostname: parsed.hostname,
      path: parsed.pathname + parsed.search,
      port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
      method: "GET",
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; TorrentSearch/1.0)",
        Accept: "application/json, text/html, */*",
        ...opts.headers,
      },
      timeout: 10000,
    };
    const req = lib.request(options, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        return fetch(res.headers.location, opts).then(resolve).catch(reject);
      }
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode, body: data }));
    });
    req.on("error", reject);
    req.on("timeout", () => { req.destroy(); reject(new Error("Timeout")); });
    req.end();
  });
}

function safeJSON(str) {
  try { return JSON.parse(str); } catch { return null; }
}

function num(v) {
  const n = parseInt(v, 10);
  return isNaN(n) ? 0 : n;
}

// ─── Site scrapers ───────────────────────────────────────────────────────────

async function searchYTS(query) {
  const r = await fetch(
    `https://yts.mx/api/v2/list_movies.json?query_term=${encodeURIComponent(query)}&limit=20&sort_by=download_count`
  );
  const j = safeJSON(r.body);
  const movies = j?.data?.movies || [];
  return movies.map((m) => ({
    site: "YTS",
    title: `${m.title} (${m.year})`,
    size: m.torrents?.[0]?.size || "?",
    seeds: num(m.torrents?.[0]?.seeds),
    peers: num(m.torrents?.[0]?.peers),
    downloads: num(m.torrents?.[0]?.seeds) * 10, // estimate
    magnet: `magnet:?xt=urn:btih:${m.torrents?.[0]?.hash}&dn=${encodeURIComponent(m.title_long)}`,
    url: m.url,
    category: m.genres?.[0] || "Movie",
    added: m.date_uploaded,
  }));
}

async function searchTPB(query) {
  // The Pirate Bay via apibay.org
  const r = await fetch(
    `https://apibay.org/q.php?q=${encodeURIComponent(query)}&cat=0`
  );
  const j = safeJSON(r.body);
  if (!Array.isArray(j) || j[0]?.name === "No results returned") return [];
  return j.slice(0, 20).map((t) => {
    const trackers = [
      "udp://tracker.opentrackr.org:1337/announce",
      "udp://open.tracker.cl:1337/announce",
      "udp://tracker.openbittorrent.com:6969/announce",
    ].map(encodeURIComponent).join("&tr=");
    return {
      site: "The Pirate Bay",
      title: t.name,
      size: formatBytes(num(t.size)),
      seeds: num(t.seeders),
      peers: num(t.leechers),
      downloads: num(t.seeders) + num(t.leechers),
      magnet: `magnet:?xt=urn:btih:${t.info_hash}&dn=${encodeURIComponent(t.name)}&tr=${trackers}`,
      url: `https://thepiratebay.org/description.php?id=${t.id}`,
      category: catName(num(t.category)),
      added: new Date(num(t.added) * 1000).toISOString().slice(0, 10),
    };
  });
}

async function search1337x(query) {
  // Use 1337x search page scraping
  const r = await fetch(
    `https://1337x.to/search/${encodeURIComponent(query)}/1/`
  );
  if (r.status !== 200) return [];
  const rows = r.body.match(/<tr>([\s\S]*?)<\/tr>/g) || [];
  const results = [];
  for (const row of rows.slice(1, 21)) {
    const name = row.match(/class="name"[^>]*>.*?<a[^>]*>(.*?)<\/a>/)?.[1]?.replace(/<[^>]+>/g, "").trim();
    const link = row.match(/href="(\/torrent\/[^"]+)"/)?.[1];
    const seeds = num(row.match(/class="seeds">(\d+)<\/td>/)?.[1]);
    const peers = num(row.match(/class="leeches">(\d+)<\/td>/)?.[1]);
    const size = row.match(/class="size"[^>]*>([\d.]+ (?:B|KB|MB|GB|TB))/)?.[1] || "?";
    if (!name || !link) continue;
    results.push({
      site: "1337x",
      title: name,
      size,
      seeds,
      peers,
      downloads: seeds + peers,
      magnet: null,
      url: `https://1337x.to${link}`,
      category: "General",
      added: "",
    });
  }
  return results;
}

async function searchRARBG(query) {
  // RARBG is offline; use torrentapi.org (same owner) - also offline
  // Fallback: search via unofficial mirror index
  try {
    const r = await fetch(
      `https://rargb.to/search/?search=${encodeURIComponent(query)}`
    );
    if (r.status !== 200) return [];
    const rows = r.body.match(/<tr class="lista2">[\s\S]*?<\/tr>/g) || [];
    return rows.slice(0, 15).map((row) => {
      const title = row.match(/<a[^>]+title="([^"]+)"/)?.[1] || "Unknown";
      const seeds = num(row.match(/class="green"[^>]*>(\d+)/)?.[1]);
      const peers = num(row.match(/class="red2"[^>]*>(\d+)/)?.[1]);
      const size = row.match(/(\d+\.?\d*\s*(?:GB|MB|KB|TB))/i)?.[1] || "?";
      return {
        site: "RARBG",
        title,
        size,
        seeds,
        peers,
        downloads: seeds * 8,
        magnet: null,
        url: "https://rargb.to",
        category: "General",
        added: "",
      };
    }).filter((t) => t.title !== "Unknown");
  } catch { return []; }
}

async function searchNyaa(query) {
  const r = await fetch(
    `https://nyaa.si/?page=rss&q=${encodeURIComponent(query)}&c=0_0&f=0`
  );
  if (r.status !== 200) return [];
  const items = r.body.match(/<item>([\s\S]*?)<\/item>/g) || [];
  return items.slice(0, 15).map((item) => {
    const title = item.match(/<title><!\[CDATA\[(.*?)\]\]><\/title>/)?.[1] || item.match(/<title>(.*?)<\/title>/)?.[1] || "?";
    const magnet = item.match(/magnet:\?[^<"]+/)?.[0] || null;
    const seeds = num(item.match(/<nyaa:seeders>(\d+)<\/nyaa:seeders>/)?.[1]);
    const peers = num(item.match(/<nyaa:leechers>(\d+)<\/nyaa:leechers>/)?.[1]);
    const size = item.match(/<nyaa:size>([^<]+)<\/nyaa:size>/)?.[1] || "?";
    const downloads = num(item.match(/<nyaa:downloads>(\d+)<\/nyaa:downloads>/)?.[1]);
    const link = item.match(/<link>(.*?)<\/link>/)?.[1] || "#";
    return {
      site: "Nyaa",
      title,
      size,
      seeds,
      peers,
      downloads: downloads || seeds * 5,
      magnet,
      url: link,
      category: "Anime",
      added: "",
    };
  });
}

async function searchEZTV(query) {
  const r = await fetch(
    `https://eztv.re/api/get-torrents?imdb_id=0&limit=20&page=1&keywords=${encodeURIComponent(query)}`
  );
  const j = safeJSON(r.body);
  const torrents = j?.torrents || [];
  return torrents.map((t) => ({
    site: "EZTV",
    title: t.title,
    size: formatBytes(num(t.size_bytes)),
    seeds: num(t.seeds),
    peers: num(t.peers),
    downloads: num(t.seeds) * 6,
    magnet: t.magnet_url,
    url: t.episode_url,
    category: "TV",
    added: new Date(num(t.date_released_unix) * 1000).toISOString().slice(0, 10),
  }));
}

async function searchLimetorrents(query) {
  const r = await fetch(
    `https://www.limetorrents.lol/searchrss/${encodeURIComponent(query)}/`
  );
  if (r.status !== 200) return [];
  const items = r.body.match(/<item>([\s\S]*?)<\/item>/g) || [];
  return items.slice(0, 15).map((item) => {
    const title = item.match(/<title>(.*?)<\/title>/)?.[1] || "?";
    const seeds = num(item.match(/<seeds>(\d+)<\/seeds>/)?.[1]);
    const peers = num(item.match(/<peers>(\d+)<\/peers>/)?.[1]);
    const size = item.match(/<size>([^<]+)<\/size>/)?.[1] || "?";
    const link = item.match(/<link>(.*?)<\/link>/)?.[1] || "#";
    const magnet = item.match(/(magnet:\?[^<"\s]+)/)?.[1] || null;
    return {
      site: "LimeTorrents",
      title: title.replace(/&amp;/g, "&").replace(/<!\[CDATA\[|\]\]>/g, ""),
      size,
      seeds,
      peers,
      downloads: seeds * 7,
      magnet,
      url: link,
      category: "General",
      added: "",
    };
  });
}

async function searchTorrentGalaxy(query) {
  const r = await fetch(
    `https://tgx.rs/torrent/search/?search=${encodeURIComponent(query)}&lang=0&nox=2`
  );
  if (r.status !== 200) return [];
  const rows = r.body.match(/<div class="tgxtablerow[^"]*">([\s\S]*?)<\/div>\s*<\/div>/g) || [];
  return rows.slice(0, 15).map((row) => {
    const title = row.match(/class="tgxtablecell collapsehide truncate[^"]*">\s*<a[^>]*>(.*?)<\/a>/)?.[1]?.replace(/<[^>]+>/g, "") || "?";
    const seeds = num(row.match(/class="tgxtablecell txlight">(\d+)<\/span>/)?.[1]);
    const peers = num(row.match(/class="tgxtablecell txlight"><font[^>]*>(\d+)/)?.[1]);
    const size = row.match(/class="tgxtablecell hidden-xs">([\d.]+ (?:B|KB|MB|GB|TB))/i)?.[1] || "?";
    const magnet = row.match(/(magnet:\?[^"]+)/)?.[1] || null;
    return {
      site: "TorrentGalaxy",
      title: title.trim(),
      size,
      seeds,
      peers,
      downloads: seeds * 9,
      magnet,
      url: "https://tgx.rs",
      category: "General",
      added: "",
    };
  }).filter((t) => t.title && t.title !== "?");
}

// ─── Utils ────────────────────────────────────────────────────────────────────

function formatBytes(bytes) {
  if (!bytes || bytes === 0) return "?";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (bytes >= 1024 && i < units.length - 1) { bytes /= 1024; i++; }
  return `${bytes.toFixed(1)} ${units[i]}`;
}

function catName(id) {
  const cats = {
    100: "Audio", 200: "Video", 300: "Apps", 400: "Games",
    500: "Porn", 600: "Other", 207: "HD Movies", 205: "TV",
  };
  return cats[id] || cats[Math.floor(id / 100) * 100] || "Other";
}

// ─── Site registry ────────────────────────────────────────────────────────────

const SITES = {
  yts: { name: "YTS", fn: searchYTS, color: "#00b4d8" },
  tpb: { name: "The Pirate Bay", fn: searchTPB, color: "#6c3483" },
  "1337x": { name: "1337x", fn: search1337x, color: "#e74c3c" },
  rarbg: { name: "RARBG", fn: searchRARBG, color: "#e67e22" },
  nyaa: { name: "Nyaa", fn: searchNyaa, color: "#2ecc71" },
  eztv: { name: "EZTV", fn: searchEZTV, color: "#3498db" },
  limetorrents: { name: "LimeTorrents", fn: searchLimetorrents, color: "#1abc9c" },
  torrentgalaxy: { name: "TorrentGalaxy", fn: searchTorrentGalaxy, color: "#9b59b6" },
};

// ─── HTTP Server ──────────────────────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
  const parsed = url.parse(req.url, true);

  // Serve index.html
  if (parsed.pathname === "/" || parsed.pathname === "/index.html") {
    const html = fs.readFileSync(path.join(__dirname, "index.html"));
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(html);
  }

  // Search API
  if (parsed.pathname === "/api/search") {
    const query = parsed.query.q?.trim();
    const sitesParam = parsed.query.sites || Object.keys(SITES).join(",");
    const selectedSites = sitesParam.split(",").filter((s) => SITES[s]);

    if (!query) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "No query" }));
    }

    res.writeHead(200, {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
    });

    const promises = selectedSites.map(async (siteKey) => {
      try {
        const results = await SITES[siteKey].fn(query);
        return results;
      } catch (e) {
        console.error(`[${siteKey}] Error:`, e.message);
        return [];
      }
    });

    const allResults = (await Promise.allSettled(promises))
      .flatMap((r) => (r.status === "fulfilled" ? r.value : []))
      .sort((a, b) => b.downloads - a.downloads);

    res.end(JSON.stringify({ results: allResults, total: allResults.length }));
    return;
  }

  // Sites list
  if (parsed.pathname === "/api/sites") {
    res.writeHead(200, { "Content-Type": "application/json" });
    const sites = Object.entries(SITES).map(([id, s]) => ({ id, name: s.name, color: s.color }));
    return res.end(JSON.stringify(sites));
  }

  // ── POST /api/download/add ── start a download
  if (parsed.pathname === "/api/download/add" && req.method === "POST") {
    let body = "";
    req.on("data", c => (body += c));
    req.on("end", async () => {
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Access-Control-Allow-Origin", "*");
      let payload;
      try { payload = JSON.parse(body); } catch {
        res.writeHead(400); return res.end(JSON.stringify({ error: "Bad JSON" }));
      }
      const { magnet, torrentBase64, savePath } = payload;
      const torrentId = magnet || (torrentBase64 ? Buffer.from(torrentBase64, "base64") : null);
      if (!torrentId) { res.writeHead(400); return res.end(JSON.stringify({ error: "Cần magnet hoặc file torrent" })); }
      const dest = savePath || path.join(os.homedir(), "Downloads");
      try { fs.mkdirSync(dest, { recursive: true }); } catch {}
      let wt;
      try { wt = await getWT(); } catch (e) {
        res.writeHead(500); return res.end(JSON.stringify({ error: e.message }));
      }
      const id = ++dlCounter;
      try {
        const torrent = wt.add(torrentId, { path: dest }, (t) => {
          console.log(`[DL ${id}] Ready: ${t.name}`);
        });
        torrent.on("error", (e) => console.error(`[DL ${id}] Error:`, e.message));
        downloads.set(id, { torrent, savePath: dest, addedAt: Date.now() });
        res.writeHead(200);
        res.end(JSON.stringify({ id, message: "Đang thêm torrent..." }));
      } catch (e) {
        res.writeHead(500); res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // ── GET /api/download/status ── all downloads progress
  if (parsed.pathname === "/api/download/status") {
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Access-Control-Allow-Origin", "*");
    const list = [];
    for (const [id, { torrent, savePath, addedAt }] of downloads) {
      list.push({
        id,
        name: torrent.name || "Đang lấy metadata...",
        progress: torrent.progress || 0,
        downloadSpeed: torrent.downloadSpeed || 0,
        uploadSpeed: torrent.uploadSpeed || 0,
        downloaded: torrent.downloaded || 0,
        length: torrent.length || 0,
        numPeers: torrent.numPeers || 0,
        ratio: torrent.ratio || 0,
        timeRemaining: torrent.timeRemaining || null,
        done: torrent.done || false,
        paused: torrent.paused || false,
        savePath,
        addedAt,
        files: (torrent.files || []).map(f => ({
          name: f.name,
          length: f.length,
          progress: f.progress,
        })),
      });
    }
    res.writeHead(200);
    res.end(JSON.stringify(list));
    return;
  }

  // ── POST /api/download/action ── pause/resume/remove
  if (parsed.pathname === "/api/download/action" && req.method === "POST") {
    let body = "";
    req.on("data", c => (body += c));
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Access-Control-Allow-Origin", "*");
      let payload;
      try { payload = JSON.parse(body); } catch {
        res.writeHead(400); return res.end(JSON.stringify({ error: "Bad JSON" }));
      }
      const { id, action } = payload;
      const dl = downloads.get(Number(id));
      if (!dl) { res.writeHead(404); return res.end(JSON.stringify({ error: "Không tìm thấy" })); }
      if (action === "pause") dl.torrent.pause();
      else if (action === "resume") dl.torrent.resume();
      else if (action === "remove") {
        dl.torrent.destroy();
        downloads.delete(Number(id));
      }
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }

  // ── GET /api/download/paths ── suggest common save paths
  if (parsed.pathname === "/api/download/paths") {
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Access-Control-Allow-Origin", "*");
    const home = os.homedir();
    const suggestions = [
      path.join(home, "Downloads"),
      path.join(home, "Desktop"),
      path.join(home, "Videos"),
      path.join(home, "Movies"),
      path.join(home, "Music"),
    ].filter(p => { try { return fs.existsSync(p); } catch { return false; } });
    res.writeHead(200);
    res.end(JSON.stringify(suggestions));
    return;
  }

  // ── OPTIONS preflight ──
  if (req.method === "OPTIONS") {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.writeHead(204); return res.end();
  }

  res.writeHead(404);
  res.end("Not found");
});

server.listen(PORT, () => {
  console.log(`🔍 Torrent Search running at http://localhost:${PORT}`);
});
