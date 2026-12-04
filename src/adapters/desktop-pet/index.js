const { createOpenPetsAdapter } = require("./openpets");

/**
 * Resolve the configured desktop-pet adapter, or null when the feature is off.
 * The semantic service treats null as "no pet installed" and degrades quietly,
 * so a missing desktop app never breaks a chat turn.
 */
function createDesktopPetAdapter(config = {}) {
  const kind = String(config.desktopPetAdapter || "").trim().toLowerCase();
  if (!kind || kind === "off" || kind === "none") {
    return null;
  }
  if (kind === "openpets") {
    return createOpenPetsAdapter({
      petId: config.desktopPetId || "",
      discoveryFile: config.desktopPetDiscoveryFile || "",
    });
  }
  throw new Error(`Unknown desktop pet adapter: ${kind}`);
}

module.exports = { createDesktopPetAdapter };
