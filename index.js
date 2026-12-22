import cron from "node-cron";
import fs from "fs";
import net from "net";
import { fileURLToPath } from "url";

const API_URL = "https://api.hosting.ionos.com/dns/v1";
const REQUEST_TIMEOUT_MS = 15_000;
// Compare the records with IONOS this often, even if the IP did not change
const RESYNC_INTERVAL_MS = 15 * 60_000;

// Several providers per address family, so one outage does not stop the updates
const IP_PROVIDERS = {
    A: ["https://api.ipify.org", "https://ipv4.icanhazip.com"],
    AAAA: ["https://api6.ipify.org", "https://ipv6.icanhazip.com"]
};

const log = (message) => console.log(`${new Date().toISOString()} ${message}`);
const logError = (message) => console.error(`${new Date().toISOString()} ERROR ${message}`);

// fetch() reports network problems only as "fetch failed", the reason is in error.cause
const describe = (error) => error.cause ? `${error.message} (${error.cause.code ?? error.cause.message})` : error.message;

// Read a true/false environment variable. A typo must not silently count as false.
const envFlag = (key, fallback) => {
    const value = process.env[key]?.trim().toLowerCase();
    if (!value) return fallback;
    if (value !== "true" && value !== "false") throw new Error(`${key} must be true or false, not "${value}"`);
    return value === "true";
};

// Load the configuration from environment variables and config.json, the environment wins
const loadConfig = () => {
    const env = process.env;
    const path = env.CONFIG_PATH || fileURLToPath(new URL("./config.json", import.meta.url));
    let file = null;
    try {
        file = JSON.parse(fs.readFileSync(path, "utf8"));
    } catch (error) {
        // config.json is optional if everything comes from the environment
        if (error.code !== "ENOENT" || env.CONFIG_PATH) throw new Error(`Could not read ${path}: ${error.message}`);
    }

    const apiKey = env.IONOS_API_KEY || file?.apiKey;
    const domainName = env.DOMAIN_NAME || file?.domainName;
    const names = [domainName, env.DOMAIN_WILDCARD || file?.domainWildcard]
        .filter(Boolean)
        .map((name) => name.trim().toLowerCase().replace(/\.$/, ""));
    // Without config.json both address families are enabled by default
    const ipv4 = envFlag("IPV4", file ? file.ipv4 : true);
    const ipv6 = envFlag("IPV6", file ? file.ipv6 : true);
    const types = [ipv4 && "A", ipv6 && "AAAA"].filter(Boolean);
    const ttl = Number(env.TTL || (file?.ttl ?? 300));

    if (!apiKey) throw new Error(`API key is missing, set IONOS_API_KEY or "apiKey" in config.json`);
    if (!domainName) throw new Error(`Domain is missing, set DOMAIN_NAME or "domainName" in config.json`);
    if (!types.length) throw new Error("IPv4 and IPv6 are both disabled, enable at least one");
    if (!Number.isInteger(ttl) || ttl <= 0) throw new Error("TTL must be a positive number of seconds");

    return { apiKey, zoneId: env.ZONE_ID || file?.zoneId, ttl, names, types };
};

const config = loadConfig();
const dryRun = envFlag("DRY_RUN", false);

// Call the IONOS API and fail loudly on every non-successful response
const api = async (method, path, body) => {
    const response = await fetch(`${API_URL}${path}`, {
        method,
        body: body && JSON.stringify(body),
        headers: {
            "X-API-Key": config.apiKey,
            "Accept": "application/json",
            "Content-Type": "application/json"
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });

    const text = await response.text();
    if (!response.ok) {
        throw new Error(`IONOS ${method} ${path} returned ${response.status}: ${text}`);
    }

    return text ? JSON.parse(text) : null;
};

// Find the zone which contains the configured domain
let zoneId = config.zoneId;
const getZoneId = async () => {
    if (zoneId) return zoneId;

    const domain = config.names[0];
    const zone = (await api("GET", "/zones"))
        .filter(({ name }) => domain === name || domain.endsWith(`.${name}`))
        .sort((a, b) => b.name.length - a.name.length)[0];
    if (!zone) throw new Error(`No IONOS zone found for ${domain}`);

    zoneId = zone.id;
    return zoneId;
};

// Get the current public address for a record type, or null if it cannot be determined
const lookupFailed = new Set();
const getPublicIP = async (type) => {
    const isValid = type === "A" ? net.isIPv4 : net.isIPv6;
    const errors = [];

    for (const url of IP_PROVIDERS[type]) {
        try {
            const response = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
            const ip = (await response.text()).trim();
            if (response.ok && isValid(ip)) {
                if (lookupFailed.delete(type)) log(`Public address for ${type} records is available again`);
                return ip;
            }
            errors.push(`${url}: unexpected response ${response.status}`);
        } catch (error) {
            errors.push(`${url}: ${describe(error)}`);
        }
    }

    // Only log the first failure, otherwise a missing IPv6 floods the log
    if (!lookupFailed.has(type)) {
        lookupFailed.add(type);
        logError(`No public address for ${type} records, they stay unchanged. ${errors.join(", ")}`);
    }
    return null;
};

// IPv6 addresses can be written in several ways, bring them into one form before comparing
const normalize = (ip) => net.isIPv6(ip) ? new URL(`http://[${ip}]`).hostname : ip;

// Make the records at IONOS match the current addresses. Returns false if anything failed.
const syncRecords = async (ips) => {
    const id = await getZoneId();
    const { records } = await api("GET", `/zones/${id}`);
    let success = true;

    for (const name of config.names) {
        for (const [type, ip] of Object.entries(ips)) {
            const existing = records.filter((record) => record.type === type && record.name.toLowerCase() === name);
            const data = { content: ip, ttl: config.ttl, prio: 0, disabled: false };

            try {
                if (!existing.length) {
                    log(`${dryRun ? "[dry run] Would create" : "Creating"} ${type} record ${name} -> ${ip}`);
                    if (!dryRun) await api("POST", `/zones/${id}/records`, [{ name, type, ...data }]);
                    continue;
                }

                for (const record of existing) {
                    if (normalize(record.content) === normalize(ip) && record.ttl === config.ttl && !record.disabled) continue;

                    log(`${dryRun ? "[dry run] Would update" : "Updating"} ${type} record ${name}: ${record.content} -> ${ip}`);
                    if (!dryRun) await api("PUT", `/zones/${id}/records/${record.id}`, data);
                }
            } catch (error) {
                success = false;
                logError(`${type} record ${name}: ${describe(error)}`);
            }
        }
    }

    return success;
};

let syncedState = null;
let syncedAt = 0;
let running = false;

// Check the addresses and update the records if needed. A failed run is repeated on the next check.
const check = async () => {
    if (running) return;
    running = true;

    try {
        const ips = {};
        for (const type of config.types) {
            const ip = await getPublicIP(type);
            if (ip) ips[type] = ip;
        }
        if (!Object.keys(ips).length) return;

        const state = JSON.stringify(ips);
        if (state === syncedState && Date.now() - syncedAt < RESYNC_INTERVAL_MS) return;

        if (await syncRecords(ips)) {
            if (state !== syncedState && !dryRun) log(`Records are up to date: ${Object.values(ips).join(", ")}`);
            syncedState = state;
            syncedAt = Date.now();
        } else {
            syncedState = null;
        }
    } catch (error) {
        syncedState = null;
        logError(describe(error));
    } finally {
        running = false;
    }
};

// Docker stops containers with SIGTERM, which Node ignores when it runs as PID 1
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => process.exit(0));

log(`Watching ${config.names.join(", ")} (${config.types.join(", ")})${dryRun ? " in dry run mode" : ""}`);
await check();
// Once per minute
cron.schedule("10 * * * * *", check);
