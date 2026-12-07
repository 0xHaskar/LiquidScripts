/*
 * XrayTap — LiquidBounce Script API v3
 * Version 2.3.0 — block-selection notify list (multiChoose for chat alerts)
 *
 * APPROACH:
 *   - Scan cube around player for AIR blocks (once per rescanInterval or on move).
 *   - Build a queue of all tappable stone-neighbors-of-air.
 *   - Tap from queue: N taps per tick (burst mode), minimal delay.
 *   - Server reveals ore within matchRadius of each tap.
 *
 * v2.3 CHANGES:
 *   - New setting "Notify on find" (multiChoose) — pick which ore types
 *     trigger a chat alert. Default: diamond_ore, deepslate_diamond_ore,
 *     ancient_debris. ALL ore types are still tracked in disable stats,
 *     this only controls in-chat notifications + foundCount.
 *   - Custom-profile settings list reorganized (prefix grouped).
 *     NOTE: Script API v3 does NOT support collapsible setting groups —
 *     settings remain a flat list. Use a preset profile to ignore them.
 *
 * v2.2.1: added Insane profile (burst=5, delay=25-60ms, rescan=250ms).
 *         WARNING: sends ~100 START_DESTROY_BLOCK packets per second.
 *         Most servers WILL kick for this. Use only on lenient servers.
 *
 * v2.2 CHANGES (SPEED):
 *   - Pre-computed candidate QUEUE — no more scanning every tick.
 *     Rebuild only when player moves >2 blocks OR after rescanInterval ms.
 *   - BURST MODE — send `tapsPerBurst` START packets per tick (default 1,
 *     up to 5). Server reveal-check fires on START event, so multiple
 *     STARTs in one tick each trigger a neighbor re-check.
 *   - New profile "Turbo": burst=3, delay=50-150ms, rescan=500ms.
 *     Expected: 15-30 taps/sec on a lenient server.
 *   - Lowered minimum Tap delay to 50ms (was 150ms).
 *
 * v2.1 (kept):
 *   - Profile system (Diagnostic/Balanced/Aggressive/Paranoid/Custom)
 *   - Separate searchRange vs tapReach
 *
 * v2.0 (kept):
 *   - No ABORT by default (implicit abort by next START)
 *
 * Author: chat assistant. Concept by user. GPL-3.0.
 */

const script = registerScript({
    name: "XrayTap",
    version: "2.3.0",
    authors: ["MeteorPlus (original concept)", "LB Script API port"]
});

/* ---------------------------------------------------------------------------
 * Mapping auto-detection
 * ------------------------------------------------------------------------- */

let MAPPING;
let BlockPos, Direction, PlayerActionPkt, Blocks;

try {
    BlockPos        = Java.type("net.minecraft.util.math.BlockPos");
    Direction       = Java.type("net.minecraft.util.math.Direction");
    PlayerActionPkt = Java.type("net.minecraft.network.packet.c2s.play.PlayerActionC2SPacket");
    Blocks          = Java.type("net.minecraft.block.Blocks");
    MAPPING = "yarn";
} catch (e) {
    BlockPos        = Java.type("net.minecraft.core.BlockPos");
    Direction       = Java.type("net.minecraft.core.Direction");
    PlayerActionPkt = Java.type("net.minecraft.network.protocol.game.ServerboundPlayerActionPacket");
    Blocks          = Java.type("net.minecraft.world.level.block.Blocks");
    MAPPING = "mojang";
}

const ACTION_START = PlayerActionPkt.Action.START_DESTROY_BLOCK;
const ACTION_ABORT = PlayerActionPkt.Action.ABORT_DESTROY_BLOCK;

const DIRS = [Direction.UP, Direction.DOWN, Direction.NORTH, Direction.SOUTH, Direction.EAST, Direction.WEST];

const BLOCK_UPDATE_CLASS = MAPPING === "yarn"
    ? "net.minecraft.network.packet.s2c.play.BlockUpdateS2CPacket"
    : "net.minecraft.network.protocol.game.ClientboundBlockUpdatePacket";

/* ---------------------------------------------------------------------------
 * Ore whitelist (for "found" tracking only)
 * ------------------------------------------------------------------------- */

let WHITELIST = [];        // Java Block instances — full list, used to skip already-visible ore
let ALL_ORE_NAMES = [];    // string enum names — for multiChoose setting options
let ORE_NAME_BY_BLOCK = []; // [{block: Java Block, name: string}] — for reverse lookup

function buildWhitelist() {
    WHITELIST = [];
    ALL_ORE_NAMES = [];
    ORE_NAME_BY_BLOCK = [];
    const candidates = [
        "DIAMOND_ORE", "DEEPSLATE_DIAMOND_ORE",
        "ANCIENT_DEBRIS",
        "EMERALD_ORE", "DEEPSLATE_EMERALD_ORE",
        "GOLD_ORE", "DEEPSLATE_GOLD_ORE", "NETHER_GOLD_ORE",
        "LAPIS_ORE", "DEEPSLATE_LAPIS_ORE",
        "REDSTONE_ORE", "DEEPSLATE_REDSTONE_ORE",
        "IRON_ORE", "DEEPSLATE_IRON_ORE",
        "COPPER_ORE", "DEEPSLATE_COPPER_ORE",
        "COAL_ORE", "DEEPSLATE_COAL_ORE",
        "NETHER_QUARTZ_ORE",
    ];
    for (const name of candidates) {
        try {
            const block = Blocks[name];
            if (block) {
                WHITELIST.push(block);
                ALL_ORE_NAMES.push(name);
                ORE_NAME_BY_BLOCK.push({ block: block, name: name });
            }
        } catch (e) {}
    }
}
buildWhitelist();

/* Reverse lookup: Java Block → ore enum name (e.g. "DIAMOND_ORE").
   Returns null if not in our ore list. */
function getOreName(block) {
    if (!block) return null;
    for (let i = 0; i < ORE_NAME_BY_BLOCK.length; i++) {
        try {
            if (ORE_NAME_BY_BLOCK[i].block.equals(block)) {
                return ORE_NAME_BY_BLOCK[i].name;
            }
        } catch (e) {}
    }
    return null;
}

/* Check if a revealed block is in the user's "Notify on find" selection. */
function isNotifyBlock(block) {
    if (!mod) return false;
    const name = getOreName(block);
    if (!name) return false;
    const selected = multiChooseAsArray(mod.settings.notifyBlocks.value);
    if (!selected.length) return false;
    // Use == (not ===) — even though multiChooseAsArray converts to JS strings,
    // defensive against any lingering Java String wrappers from other paths.
    // == triggers type coercion and compares string contents correctly.
    for (let i = 0; i < selected.length; i++) {
        if (selected[i] == name) return true;
    }
    return false;
}

/* Convert multiChoose setting value to a real JS array of strings.
   GraalVM returns Java List<String> (or sometimes a Set), which doesn't
   have .length AND returns Java String elements (not JS strings).
   Java String === JS string is FALSE in GraalVM even when content matches,
   so we MUST convert each element via String() to avoid comparison bugs. */
function multiChooseAsArray(v) {
    if (!v) return [];
    // Already a JS array
    if (Array.isArray(v)) {
        const arr = [];
        for (let i = 0; i < v.length; i++) arr.push(String(v[i]));
        return arr;
    }
    // Java List — use .size() + .get(i)
    try {
        if (typeof v.size === "function") {
            const n = v.size();
            const arr = [];
            for (let i = 0; i < n; i++) arr.push(String(v.get(i)));
            return arr;
        }
    } catch (e) {}
    // Java array or array-like — use .length
    try {
        if (typeof v.length === "number") {
            const arr = [];
            for (let i = 0; i < v.length; i++) arr.push(String(v[i]));
            return arr;
        }
    } catch (e) {}
    // Iterable (Java Set, Collection)
    try {
        if (typeof v.iterator === "function") {
            const arr = [];
            const it = v.iterator();
            while (it.hasNext()) arr.push(String(it.next()));
            return arr;
        }
    } catch (e) {}
    // Last resort: try Java.from (works for Java arrays)
    try {
        const arr = Java.from(v);
        if (arr && arr.length) {
            const out = [];
            for (let i = 0; i < arr.length; i++) out.push(String(arr[i]));
            return out;
        }
    } catch (e) {}
    return [];
}

/* ---------------------------------------------------------------------------
 * Profile presets
 * ------------------------------------------------------------------------- */

const PROFILES = {
    "Diagnostic": {
        searchRange:    4,
        tapReach:       4,
        tapDelayMin:    500,
        tapDelayMax:    1000,
        maxTaps:        30,
        matchRadius:    2,
        tapsPerBurst:   1,
        rescanInterval: 1000,
        rescanOnMove:   true,
        sendAbort:      false,
        abortDelay:     50,
        verbose:        true,
    },
    "Balanced": {
        searchRange:    6,
        tapReach:       5,
        tapDelayMin:    200,
        tapDelayMax:    500,
        maxTaps:        0,
        matchRadius:    2,
        tapsPerBurst:   1,
        rescanInterval: 1000,
        rescanOnMove:   true,
        sendAbort:      false,
        abortDelay:     50,
        verbose:        false,
    },
    "Aggressive": {
        searchRange:    7,
        tapReach:       5,
        tapDelayMin:    100,
        tapDelayMax:    250,
        maxTaps:        0,
        matchRadius:    2,
        tapsPerBurst:   2,
        rescanInterval: 750,
        rescanOnMove:   true,
        sendAbort:      false,
        abortDelay:     50,
        verbose:        false,
    },
    "Turbo": {
        searchRange:    6,
        tapReach:       5,
        tapDelayMin:    50,
        tapDelayMax:    150,
        maxTaps:        0,
        matchRadius:    2,
        tapsPerBurst:   3,
        rescanInterval: 500,
        rescanOnMove:   true,
        sendAbort:      false,
        abortDelay:     30,
        verbose:        false,
    },
    "Insane": {
        searchRange:    8,
        tapReach:       6,
        tapDelayMin:    25,
        tapDelayMax:    60,
        maxTaps:        0,
        matchRadius:    2,
        tapsPerBurst:   5,
        rescanInterval: 250,
        rescanOnMove:   true,
        sendAbort:      false,
        abortDelay:     20,
        verbose:        false,
    },
    "Paranoid": {
        searchRange:    4,
        tapReach:       4,
        tapDelayMin:    600,
        tapDelayMax:    1200,
        maxTaps:        100,
        matchRadius:    2,
        tapsPerBurst:   1,
        rescanInterval: 1500,
        rescanOnMove:   true,
        sendAbort:      true,
        abortDelay:     100,
        verbose:        false,
    },
};

/* ---------------------------------------------------------------------------
 * State
 * ------------------------------------------------------------------------- */

const tapped = new Set();
const foundKeys = new Set();
const pendingAborts = [];
let tapCount = 0;
let tapFailures = 0;
let nextTapAt = 0;
let maxTapsReached = false;
let lastProfile = null;

// v2.2: pre-computed candidate queue
let candidateQueue = [];
let lastScanX = 0, lastScanY = 0, lastScanZ = 0;
let lastScanTime = 0;

let blockUpdateCount = 0;
let blockUpdatesAtTapped = 0;
let blockUpdatesNearTapped = 0;
let blockUpdatesMatchingWhitelist = 0;
let blockUpdatesNotMatchingWhitelist = 0;
let blockUpdatesAir = 0;
let blockUpdatesMissingPosOrState = 0;

let foundCount = 0;
let mod = null;

/* ---------------------------------------------------------------------------
 * Helpers
 * ------------------------------------------------------------------------- */

function posKey(pos) {
    return pos.getX() + "," + pos.getY() + "," + pos.getZ();
}

function randomInt(min, max) {
    return min + Math.floor(Math.random() * (max - min + 1));
}

function getWorld() {
    return MAPPING === "yarn" ? mc.world : mc.level;
}

function getPlayerBlockPos(player) {
    return MAPPING === "yarn" ? player.getBlockPos() : player.blockPosition();
}

function getBlockState(pos) {
    const world = getWorld();
    if (!world) return null;
    return world.getBlockState(pos);
}

function getConnection() {
    return mc.getConnection();
}

function sendPacket(packet) {
    const conn = getConnection();
    if (!conn) return false;
    try {
        if (MAPPING === "yarn") conn.sendPacket(packet);
        else conn.send(packet);
        return true;
    } catch (e) {
        try {
            if (typeof conn.send === "function")           conn.send(packet);
            else if (typeof conn.sendPacket === "function") conn.sendPacket(packet);
            else throw e;
            return true;
        } catch (e2) {
            return false;
        }
    }
}

function currentDimension() {
    const world = getWorld();
    if (!world) return null;
    try {
        return MAPPING === "yarn" ? world.getDimension() : world.dimension();
    } catch (e) {
        return null;
    }
}

function getBlockName(block) {
    if (!block) return "(null)";
    try {
        const component = block.getName();
        if (component) {
            try { return component.getString(); } catch (e) {}
            try { return component.toString(); } catch (e) {}
        }
    } catch (e) {}
    try { return block.getClass().getName(); } catch (e) {}
    try { return String(block); } catch (e) {}
    return "(unknown)";
}

function isSkippableBlock(block) {
    try {
        return block.equals(Blocks.AIR) ||
               block.equals(Blocks.WATER) ||
               block.equals(Blocks.LAVA) ||
               block.equals(Blocks.TORCH) ||
               block.equals(Blocks.WALL_TORCH) ||
               block.equals(Blocks.BEDROCK) ||
               block.equals(Blocks.COBBLESTONE) ||
               block.equals(Blocks.DIRT) ||
               block.equals(Blocks.GRAVEL) ||
               block.equals(Blocks.SAND);
    } catch (e) {
        return false;
    }
}

function isWhitelisted(block) {
    for (const wlBlock of WHITELIST) {
        try {
            if (block.equals(wlBlock)) return true;
        } catch (e) {}
    }
    return false;
}

function eff(name) {
    const profile = mod ? mod.settings.profile.value : "Balanced";
    if (profile === "Custom" || !(profile in PROFILES)) {
        return mod.settings[name].value;
    }
    return PROFILES[profile][name];
}

function tapMatchKind(key) {
    if (tapped.has(key)) return "exact";
    const radius = eff("matchRadius");
    if (radius <= 0) return null;
    const parts = key.split(",");
    const x = +parts[0], y = +parts[1], z = +parts[2];
    for (let dx = -radius; dx <= radius; dx++)
        for (let dy = -radius; dy <= radius; dy++)
            for (let dz = -radius; dz <= radius; dz++) {
                if (dx === 0 && dy === 0 && dz === 0) continue;
                if (tapped.has((x+dx)+","+(y+dy)+","+(z+dz))) return "near";
            }
    return null;
}

function recordFound(pos, block, source) {
    const key = posKey(pos);
    if (foundKeys.has(key)) return;
    foundKeys.add(key);
    const blockName = getBlockName(block);
    foundCount++;
    Client.displayChatMessage(
        "§8[§dXrayTap§8] §aFOUND §b" + blockName + " §7@ §f" +
        pos.getX() + "/" + pos.getY() + "/" + pos.getZ() +
        " §7(src=§e" + source + "§7, total: §e" + foundCount + "§7)"
    );
}

/* v2.2: Build full candidate list (instead of one at a time).
   Called once per rescanInterval or when player moves >2 blocks. */
function buildCandidateQueue() {
    if (!mc.player) {
        candidateQueue = [];
        return;
    }
    const playerPos = getPlayerBlockPos(mc.player);
    const px = playerPos.getX(), py = playerPos.getY(), pz = playerPos.getZ();
    const r = eff("searchRange");
    const reach = eff("tapReach");
    const reachSq = reach * reach;
    const result = [];

    for (let dx = -r; dx <= r; dx++)
        for (let dy = -r; dy <= r; dy++)
            for (let dz = -r; dz <= r; dz++) {
                const pos = new BlockPos(px + dx, py + dy, pz + dz);

                let state;
                try { state = getBlockState(pos); } catch (e) { continue; }
                if (!state) continue;

                let isAir;
                try { isAir = state.isAir(); } catch (e) { continue; }
                if (!isAir) continue;

                for (const dir of DIRS) {
                    let npos;
                    try { npos = pos.relative(dir); } catch (e) { continue; }

                    const ndx = npos.getX() - px;
                    const ndy = npos.getY() - py;
                    const ndz = npos.getZ() - pz;
                    if (ndx*ndx + ndy*ndy + ndz*ndz > reachSq) continue;

                    let nstate;
                    try { nstate = getBlockState(npos); } catch (e) { continue; }
                    if (!nstate) continue;

                    let nIsAir;
                    try { nIsAir = nstate.isAir(); } catch (e) { continue; }
                    if (nIsAir) continue;

                    const nblock = nstate.getBlock();
                    if (isSkippableBlock(nblock)) continue;
                    if (isWhitelisted(nblock)) continue;

                    const key = posKey(npos);
                    if (tapped.has(key)) continue;

                    result.push(npos);
                }
            }

    // Fisher-Yates shuffle so we don't always tap in the same scan order
    for (let i = result.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = result[i];
        result[i] = result[j];
        result[j] = tmp;
    }

    candidateQueue = result;
    lastScanX = px; lastScanY = py; lastScanZ = pz;
    lastScanTime = Date.now();
}

/* Decide whether to rebuild the queue, then do it if needed. */
function maybeRebuildQueue() {
    if (!mc.player) return;
    const now = Date.now();
    const playerPos = getPlayerBlockPos(mc.player);
    const px = playerPos.getX(), py = playerPos.getY(), pz = playerPos.getZ();

    const dx = px - lastScanX, dy = py - lastScanY, dz = pz - lastScanZ;
    const movedDist = Math.sqrt(dx*dx + dy*dy + dz*dz);

    const needRebuild =
        candidateQueue.length === 0 ||
        (eff("rescanOnMove") && movedDist > 2) ||
        (now - lastScanTime > eff("rescanInterval"));

    if (needRebuild) {
        buildCandidateQueue();
        if (eff("verbose") && candidateQueue.length > 0) {
            Client.displayChatMessage(
                "§8[§dXrayTap§8] §7queue rebuilt: §f" + candidateQueue.length + " §7candidates"
            );
        }
    }
}

function handleBlockUpdatePacket(packet) {
    blockUpdateCount++;
    try {
        const pos = packet.getPos();
        const state = packet.getBlockState ? packet.getBlockState() : packet.getState();
        if (!pos || !state) {
            blockUpdatesMissingPosOrState++;
            return;
        }

        const key = posKey(pos);
        const matchKind = tapMatchKind(key);
        if (matchKind === "exact") blockUpdatesAtTapped++;
        else if (matchKind === "near") blockUpdatesNearTapped++;

        const block = state.getBlock();
        const revealedName = getBlockName(block);
        const isAir = (() => {
            try { return state.isAir(); } catch (e) { return false; }
        })();
        if (isAir) blockUpdatesAir++;

        if (eff("verbose")) {
            const matchTag =
                matchKind === "exact" ? "§aEXACT"   :
                matchKind === "near"  ? "§eNEAR"    :
                                        "§cNO";
            Client.displayChatMessage(
                "§8[§dXrayTap§8] §7BlockUpdate §f" + key +
                " §7(tap=" + matchTag + "§7) " +
                "§7→ §b" + revealedName + (isAir ? " §7(air)" : "")
            );
        }

        if (!matchKind) return;
        if (isAir) return;

        if (isWhitelisted(block)) {
            blockUpdatesMatchingWhitelist++;
            // v2.3: only call recordFound (chat alert + counter) if the user
            // selected this ore type in "Notify on find".
            if (isNotifyBlock(block)) {
                recordFound(pos, block, matchKind);
            } else {
                // v2.3.2 diagnostic: ore matched whitelist but not notify list.
                // If this fires for DIAMOND_ORE while user has DIAMOND_ORE selected,
                // there's still a comparison bug somewhere.
                if (eff("verbose")) {
                    const oreName = getOreName(block);
                    const selected = multiChooseAsArray(mod.settings.notifyBlocks.value);
                    Client.displayChatMessage(
                        "§8[§dXrayTap§8] §eWHITELIST MATCH but NOT in notify §7@ §f" + key +
                        " §7(ore=§b" + oreName + "§7, selected=[" + selected.join(",") + "])"
                    );
                }
            }
        } else {
            blockUpdatesNotMatchingWhitelist++;
        }
    } catch (e) {
        if (eff("verbose")) {
            Client.displayChatMessage("§8[§dXrayTap§8] §cBlockUpdate handler error: §e" + (e.message || e));
        }
    }
}

/* ---------------------------------------------------------------------------
 * Module registration
 * ------------------------------------------------------------------------- */

script.registerModule({
    name: "XrayTap",
    category: "Render",
    description: "Tap air-adjacent stone to reveal hidden ore. v2.3 with block-selection notify.",
    settings: {
        profile:    Setting.choose({ name: "Profile", default: "Balanced",
                                     choices: ["Diagnostic", "Balanced", "Aggressive", "Turbo", "Insane", "Paranoid", "Custom"] }),

        // v2.3: user-selectable list of ore types that trigger a chat notification.
        // ALL ore types are still tracked in stats — this only controls which ones
        // get the in-chat "FOUND" alert + counter increment.
        notifyBlocks:   Setting.multiChoose({
            name: "Notify on find",
            default: ["DIAMOND_ORE", "DEEPSLATE_DIAMOND_ORE", "ANCIENT_DEBRIS"],
            choices: ALL_ORE_NAMES
        }),

        // "[Custom]" settings — used only when profile = "Custom".
        // NOTE: Script API v3 does not support collapsible groups; these are
        // listed flat. They are visually grouped by the "[Custom]" prefix and
        // only take effect when Profile = Custom, so you can ignore them
        // when using a preset.
        searchRange:    Setting.int({ name: "[Custom] Search range", default: 6, range: [1, 12], suffix: "blocks" }),
        tapReach:       Setting.int({ name: "[Custom] Tap reach",    default: 5, range: [1, 8],  suffix: "blocks" }),
        tapDelayMin:    Setting.int({ name: "[Custom] Tap delay min", default: 200, range: [50, 5000], suffix: "ms" }),
        tapDelayMax:    Setting.int({ name: "[Custom] Tap delay max", default: 500, range: [50, 5000], suffix: "ms" }),
        maxTaps:        Setting.int({ name: "[Custom] Max taps (0=unlimited)", default: 0, range: [0, 10000] }),
        matchRadius:    Setting.int({ name: "[Custom] Match radius", default: 2, range: [1, 4] }),
        tapsPerBurst:   Setting.int({ name: "[Custom] Taps per burst", default: 1, range: [1, 8] }),
        rescanInterval: Setting.int({ name: "[Custom] Rescan interval", default: 1000, range: [100, 10000], suffix: "ms" }),
        rescanOnMove:   Setting.boolean({ name: "[Custom] Rescan on move", default: true }),
        sendAbort:      Setting.boolean({ name: "[Custom] Send ABORT", default: false }),
        abortDelay:     Setting.int({ name: "[Custom] ABORT delay", default: 50, range: [10, 1000], suffix: "ms" }),
        verbose:        Setting.boolean({ name: "[Custom] Verbose", default: false }),

        clearTapped:    Setting.boolean({ name: "Clear tapped (toggle)", default: false }),
    }
}, (m) => {
    mod = m;

    m.on("enable", () => {
        tapped.clear();
        foundKeys.clear();
        pendingAborts.length = 0;
        tapCount = 0;
        tapFailures = 0;
        nextTapAt = 0;
        maxTapsReached = false;
        candidateQueue = [];
        lastScanX = 0; lastScanY = 0; lastScanZ = 0;
        lastScanTime = 0;
        blockUpdateCount = 0;
        blockUpdatesAtTapped = 0;
        blockUpdatesNearTapped = 0;
        blockUpdatesMatchingWhitelist = 0;
        blockUpdatesNotMatchingWhitelist = 0;
        blockUpdatesAir = 0;
        blockUpdatesMissingPosOrState = 0;
        foundCount = 0;
        lastProfile = m.settings.profile.value;

        const profile = lastProfile;
        const usingPreset = profile !== "Custom" && PROFILES[profile];
        const p = usingPreset ? PROFILES[profile] : null;

        Client.displayChatMessage(
            "§8[§dXrayTap§8] §aenabled §7(profile=§e" + profile + "§7" +
            (usingPreset ? " [preset]" : " [custom]") + ") " +
            "§7searchRange=" + (p ? p.searchRange : m.settings.searchRange.value) +
            ", tapReach=" + (p ? p.tapReach : m.settings.tapReach.value) +
            ", delay=" + (p ? p.tapDelayMin + "-" + p.tapDelayMax : m.settings.tapDelayMin.value + "-" + m.settings.tapDelayMax.value) + "ms" +
            ", burst=" + (p ? p.tapsPerBurst : m.settings.tapsPerBurst.value) +
            ", rescan=" + (p ? p.rescanInterval : m.settings.rescanInterval.value) + "ms" +
            ", maxTaps=" + (p ? (p.maxTaps === 0 ? "∞" : p.maxTaps) : (m.settings.maxTaps.value === 0 ? "∞" : m.settings.maxTaps.value)) +
            ", sendAbort=" + (p ? p.sendAbort : m.settings.sendAbort.value) +
            ", whitelist=" + WHITELIST.length + " blocks" +
            ", dim=" + currentDimension() + ")"
        );
        // v2.3: print which ore types will trigger a chat notification
        const notifyList = multiChooseAsArray(m.settings.notifyBlocks.value);
        Client.displayChatMessage(
            "§8[§dXrayTap§8] §7notify on find (" + notifyList.length + "): §b" +
            (notifyList.length ? notifyList.join(", ") : "(none — only stats, no chat alerts)")
        );
    });

    m.on("disable", () => {
        Client.displayChatMessage("§6===== XrayTap disable stats =====");
        Client.displayChatMessage("§eprofile: §f" + (lastProfile || m.settings.profile.value));
        Client.displayChatMessage("§etaps sent: §f" + tapCount);
        Client.displayChatMessage("§e  ↳ send failures: §f" + tapFailures);
        Client.displayChatMessage("§e  ↳ unique tapped positions: §f" + tapped.size);
        Client.displayChatMessage("§eblockUpdates total: §f" + blockUpdateCount);
        Client.displayChatMessage("§e  ↳ at tapped (exact):      §f" + blockUpdatesAtTapped);
        Client.displayChatMessage("§e  ↳ near tapped (in rad):   §f" + blockUpdatesNearTapped);
        Client.displayChatMessage("§e  ↳ matching whitelist:     §f" + blockUpdatesMatchingWhitelist);
        Client.displayChatMessage("§e  ↳ NOT matching whitelist: §f" + blockUpdatesNotMatchingWhitelist);
        Client.displayChatMessage("§e  ↳ air (block mined):      §f" + blockUpdatesAir);
        Client.displayChatMessage("§e  ↳ missing pos/state:      §f" + blockUpdatesMissingPosOrState);
        Client.displayChatMessage("§efound: §f" + foundCount);
        Client.displayChatMessage("§6==================================");
        tapped.clear();
        foundKeys.clear();
        pendingAborts.length = 0;
        candidateQueue = [];
    });

    m.on("playerTick", () => {
        // Detect profile change at runtime → print effective settings
        const currentProfile = m.settings.profile.value;
        if (currentProfile !== lastProfile) {
            lastProfile = currentProfile;
            const p = PROFILES[currentProfile];
            if (p) {
                Client.displayChatMessage(
                    "§8[§dXrayTap§8] §aprofile: §e" + currentProfile +
                    " §7(searchRange=" + p.searchRange +
                    ", tapReach=" + p.tapReach +
                    ", delay=" + p.tapDelayMin + "-" + p.tapDelayMax + "ms" +
                    ", burst=" + p.tapsPerBurst +
                    ", maxTaps=" + (p.maxTaps === 0 ? "∞" : p.maxTaps) +
                    ", sendAbort=" + p.sendAbort + ")"
                );
                if (currentProfile === "Insane") {
                    Client.displayChatMessage(
                        "§8[§dXrayTap§8] §c⚠ INSANE: ~100 packets/sec. " +
                        "Use only on lenient servers. Expect kicks on strict anti-cheats."
                    );
                }
            } else {
                Client.displayChatMessage("§8[§dXrayTap§8] §aprofile: §eCustom §7(use individual [Custom] settings)");
            }
            // Force queue rebuild on profile change
            candidateQueue = [];
        }

        if (m.settings.clearTapped.value) {
            tapped.clear();
            m.settings.clearTapped.value = false;
            candidateQueue = []; // force rebuild
            Client.displayChatMessage("§8[§dXrayTap§8] §etapped cache cleared");
        }

        const now = Date.now();

        // Process pending ABORT packets
        while (pendingAborts.length > 0 && pendingAborts[0].sendAt <= now) {
            const item = pendingAborts.shift();
            try {
                sendPacket(new PlayerActionPkt(ACTION_ABORT, item.pos, Direction.UP, 0));
            } catch (e) {}
        }

        if (now < nextTapAt) return;
        if (!mc.player) return;

        // Auto-disable when maxTaps reached
        const maxTapsSetting = eff("maxTaps");
        if (maxTapsSetting > 0 && tapCount >= maxTapsSetting) {
            if (!maxTapsReached) {
                maxTapsReached = true;
                Client.displayChatMessage(
                    "§8[§dXrayTap§8] §eMax taps reached (=" + maxTapsSetting + "). " +
                    "§7Manually disable to see stats. " +
                    "§7(found so far: " + foundCount + ")"
                );
            }
            return;
        }

        // v2.2: rebuild queue if needed (cheap — only when stale)
        maybeRebuildQueue();

        if (candidateQueue.length === 0) {
            // No candidates around (player in open air, or all walls tapped).
            // Short retry — the next move will likely create new candidates.
            nextTapAt = now + 100;
            return;
        }

        // v2.2: BURST MODE — send up to tapsPerBurst START packets this tick
        const burst = eff("tapsPerBurst");
        let tappedThisBurst = 0;

        for (let i = 0; i < burst && candidateQueue.length > 0; i++) {
            const target = candidateQueue.shift();
            const key = posKey(target);

            // Double-check not already tapped (queue might have stale entries)
            if (tapped.has(key)) continue;

            // Verify target is still stone (player might have mined it since queue was built)
            let curState;
            try { curState = getBlockState(target); } catch (e) { continue; }
            if (!curState) continue;
            let curIsAir;
            try { curIsAir = curState.isAir(); } catch (e) { continue; }
            if (curIsAir) continue;

            let sent = false;
            try {
                sent = sendPacket(new PlayerActionPkt(ACTION_START, target, Direction.UP, 0));
            } catch (e) {
                sent = false;
                if (eff("verbose")) {
                    Client.displayChatMessage(
                        "§8[§dXrayTap§8] §cSTART ctor error §7@ §f" + key +
                        "§7: §e" + (e.message || e)
                    );
                }
            }

            if (!sent) {
                tapFailures++;
                continue;
            }

            tapped.add(key);
            tapCount++;
            tappedThisBurst++;

            if (eff("sendAbort")) {
                pendingAborts.push({
                    pos: target,
                    sendAt: now + eff("abortDelay")
                });
            }

            if (eff("verbose")) {
                Client.displayChatMessage("§8[§dXrayTap§8] §7tap #" + tapCount + " §f" + key);
            }
        }

        if (tappedThisBurst === 0) {
            // Burst produced no real taps (all stale) — short retry
            nextTapAt = now + 50;
        } else {
            const dmin = eff("tapDelayMin");
            const dmax = eff("tapDelayMax");
            nextTapAt = now + randomInt(Math.min(dmin, dmax), Math.max(dmin, dmax));
        }
    });

    m.on("packet", (event) => {
        const packet = event.packet;
        if (!packet) return;
        let cn;
        try { cn = packet.getClass().getName(); } catch (e) { return; }

        const isBlockUpdate =
            cn === BLOCK_UPDATE_CLASS ||
            cn.endsWith("BlockUpdatePacket") ||
            cn.endsWith("BlockUpdateS2CPacket");

        if (!isBlockUpdate) return;

        handleBlockUpdatePacket(packet);
    });
});

