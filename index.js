let savedApi = null;
let log = null;
let pollTimer = null;
let pollInFlight = false;
const speakers = new Map();

function speakerIpsFrom(config) {
  return (config.speakerIps || "").split(",").map((s) => s.trim()).filter(Boolean);
}

function speakerLabel(ip, info) {
  return (info && info.friendlyName) || `Sonos ${ip}`;
}

// Reuses the SDK's own SSDP discovery (`DeviceDiscovery`). No credentials are
// needed, so both start() and the setup form's "Scan" button share it.
function discoverSpeakerDevices() {
  const { DeviceDiscovery } = require("sonos");
  return new Promise((resolve) => {
    const results = [];
    const discovery = DeviceDiscovery((device) => {
      results.push(device);
    });
    // The SDK re-emits UDP socket errors on the discovery emitter; without a
    // listener an unhandled 'error' event would crash the plugin process.
    discovery.on("error", () => {});
    setTimeout(() => {
      discovery.destroy();
      resolve(results);
    }, 5000);
  });
}

// The SDK's discovery helper hands back Sonos clients, not device
// descriptions, so every speaker still needs one description fetch. `info` is
// null when the speaker did not answer.
async function resolveSpeakers(devices) {
  const resolved = [];
  const seen = new Set();
  for (const device of devices) {
    const ip = device.host;
    if (!ip || seen.has(ip)) continue;
    seen.add(ip);
    let info = null;
    try {
      info = await device.deviceDescription();
    } catch {
      /* unreachable speaker — keep the IP as the label */
    }
    resolved.push({ sonos: device, ip, info });
  }
  return resolved;
}

async function discoverResolvedSpeakers() {
  const devices = await discoverSpeakerDevices();
  return resolveSpeakers(devices);
}

async function discoverCandidates() {
  const resolved = await discoverResolvedSpeakers();
  return resolved.map(({ ip, info }) => ({
    name: speakerLabel(ip, info),
    ip,
  }));
}

// Test action: connect with the config the plugin currently holds.
async function testConfig() {
  const config = savedApi.getConfig() || {};
  const ips = speakerIpsFrom(config);

  if (ips.length === 0) {
    const resolved = await discoverResolvedSpeakers();
    if (resolved.length === 0) return { ok: false, message: "No Sonos speakers found on the network." };
    return { ok: true, message: `Found ${resolved.length} speaker(s): ${resolved.map(({ ip, info }) => speakerLabel(ip, info)).join(", ")}.` };
  }

  const { Sonos } = require("sonos");
  const resolved = await resolveSpeakers(ips.map((ip) => new Sonos(ip)));
  const reachable = [];
  const unreachable = [];
  for (const { ip, info } of resolved) {
    if (info) reachable.push(info.friendlyName || ip);
    else unreachable.push(ip);
  }
  if (reachable.length === 0) return { ok: false, message: `No Sonos speaker answered at ${ips.join(", ")}.` };
  if (unreachable.length > 0) {
    return { ok: true, message: `Connected to ${reachable.join(", ")}. Unreachable: ${unreachable.join(", ")}.` };
  }
  return { ok: true, message: `Connected to ${reachable.join(", ")}.` };
}

async function pollSpeaker(deviceId, device) {
  try {
    const [state, volume, muted, track] = await Promise.all([
      device.getCurrentState().catch(() => "stopped"),
      device.getVolume().catch(() => 0),
      device.getMuted().catch(() => false),
      device.currentTrack().catch(() => ({})),
    ]);

    const update = { on: state === "playing", volume, muted };
    if (track && track.title) {
      update.track_name = track.title;
      if (track.artist) update.track_artist = track.artist;
    }

    savedApi.updateDeviceState(deviceId, update);
  } catch (err) {
    log("debug", `Poll error for ${deviceId}: ${err.message}`);
  }
}

module.exports = {
  async start(config, api) {
    savedApi = api;
    log = (level, msg) => api.log(level, `[Sonos] ${msg}`);

    api.onAction(async (action) => {
      if (action === "discover") return { candidates: await discoverCandidates() };
      if (action === "testConfig") return testConfig();
      throw new Error(`unknown action: ${action}`);
    });

    // Required lazily so an unconfigured/disabled plugin does not pay the
    // sonos SDK load cost at module load time.
    const { Sonos } = require("sonos");

    const speakerIps = speakerIpsFrom(config);

    let resolved;

    if (speakerIps.length > 0) {
      resolved = await resolveSpeakers(speakerIps.map((ip) => new Sonos(ip)));
      for (const { ip, info } of resolved) {
        if (info) log("info", `Found Sonos at ${ip}: ${info.friendlyName || ip}`);
        else log("warn", `No Sonos found at ${ip}`);
      }
    } else {
      log("info", "Discovering Sonos speakers via SSDP...");
      try {
        resolved = await discoverResolvedSpeakers();
        log("info", `Discovered ${resolved.length} Sonos speaker(s)`);
      } catch (err) {
        log("error", `Sonos discovery failed: ${err.message}`);
        return;
      }
    }

    for (const { sonos, ip, info } of resolved) {
      if (!info) continue;

      const deviceId = `sonos-${ip.replace(/\./g, "-")}`;
      const name = info.friendlyName || `Sonos ${ip}`;

      api.registerDevice({
        id: deviceId,
        name,
        type: "speaker",
        capabilities: ["on", "volume", "muted", "track_name", "track_artist"],
        state: { on: false, volume: 50, muted: false, track_name: "", track_artist: "" },
        metadata: {
          activity: {
            volume: { label: "Volume", threshold: 5 },
          },
          ui: {
            sections: [
              {
                title: "Playback",
                rows: [
                  { type: "toggle", key: "on", label: "Play / Pause" },
                  { type: "toggle", key: "muted", label: "Muted" },
                  {
                    type: "slider",
                    key: "volume",
                    label: "Volume",
                    min: 0,
                    max: 100,
                    step: 1,
                    unit: "%",
                  },
                ],
              },
              {
                title: "Now playing",
                rows: [
                  { type: "value", key: "track_name", label: "Track" },
                  { type: "value", key: "track_artist", label: "Artist" },
                ],
              },
            ],
          },
        },
      });

      speakers.set(deviceId, sonos);
      log("info", `Registered speaker: ${name} (${ip})`);
    }

    for (const [deviceId, sonos] of speakers) {
      await pollSpeaker(deviceId, sonos);
    }

    const interval = (config.pollInterval || 30) * 1000;
    pollTimer = setInterval(async () => {
      if (pollInFlight) return; // skip if the previous poll is still running
      pollInFlight = true;
      try {
        for (const [deviceId, sonos] of speakers) {
          await pollSpeaker(deviceId, sonos);
        }
      } finally {
        pollInFlight = false;
      }
    }, interval);
    pollTimer.unref();

    api.onCommand(async (deviceId, key, value) => {
      const sonos = speakers.get(deviceId);
      if (!sonos) return;

      try {
        if (key === "on") {
          if (value) await sonos.play();
          else await sonos.pause();
          api.updateDeviceState(deviceId, { on: !!value });
        } else if (key === "volume") {
          const vol = Math.max(0, Math.min(100, Number(value)));
          await sonos.setVolume(vol);
          api.updateDeviceState(deviceId, { volume: vol });
        } else if (key === "muted") {
          await sonos.setMuted(!!value);
          api.updateDeviceState(deviceId, { muted: !!value });
        }
      } catch (err) {
        log("error", `Command error for ${deviceId}: ${err.message}`);
      }
    });

    log("info", `Sonos plugin started with ${speakers.size} speaker(s)`);
  },

  stop() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    pollInFlight = false;
    speakers.clear();
  },

  setConfig(cfg) {
    this.stop();
    this.start(cfg, savedApi);
  },
};
