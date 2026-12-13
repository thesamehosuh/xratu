import { readBoundedFile } from '../tooling/boundedRead';
/**
 * Read-only, cross-platform subscription & config importer from installed
 * desktop proxy clients (Clash Verge / Rev, Mihomo Party / Clash Party,
 * Clash Nyanpasu, Clash for Windows, FlClash, Hiddify, Nekoray / Nekobox,
 * v2rayN, and standalone Mihomo / Clash CLI).
 *
 * Security & Privacy guarantees:
 *  - Strictly read-only: NEVER modifies or deletes source client files.
 *  - Rejects symlink files and path traversal. Text is bounded at 4 MiB, SQLite at 64 MiB.
 *  - Never exposes raw subscription URLs, tokens, or node secrets to callers
 *    of public preview views (`ExternalProxyImportPreview`).
 *  - Reuses `parseSubscriptionPayload` so every imported node passes the same
 *    strict allowlist, private-IP blocking, and deterministic ASCII ID rules.
 */

import { readV2rayDatabase, v2rayProfiles } from './v2rayN';
import { createHash } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import * as os from 'node:os';
import path from 'node:path';
import {
    maskSubscriptionSource,
    parseSubscriptionPayload,
    type NormalizedProxyNode,
} from './subscriptionParser';

export interface DiscoveredClientProfile {
    /** Stable opaque candidate ID for staging selection (contains no secrets). */
    id: string;
    /** Display name of the source proxy client (e.g. "Clash Verge", "FlClash", "Hiddify"). */
    client: string;
    /** Profile / subscription name. */
    name: string;
    sourceType: 'url' | 'inline';
    /** Raw subscription URL or inline YAML/URI payload (stays in host staging memory only!). */
    rawSource: string;
    /** Safe redacted preview string for UI display. */
    maskedSource: string;
    /** Pre-parsed valid nodes from the client's cached local config, when available. */
    nodes: NormalizedProxyNode[];
    /** True when nodes were not cached locally and must be fetched from `rawSource` URL on import. */
    needsFetch: boolean;
    uploadBytes?: number;
    downloadBytes?: number;
    totalBytes?: number;
    expireAt?: number;
    updatedAt?: number;
}

export interface DiscoverClientOptions {
    homeDir?: string;
    appDataDir?: string;
    localAppDataDir?: string;
    platform?: NodeJS.Platform;
    clientFolder?: string;
}

const MAX_READ_BYTES = 4 * 1024 * 1024;
const MAX_PROFILES = 60;

async function readRegularFileBounded(filePath: string): Promise<string | null> {
    try {
        const bytes = await readBoundedFile(filePath, MAX_READ_BYTES, true);
        if (!bytes.length || bytes.length > MAX_READ_BYTES) return null;
        return bytes.toString('utf8').replace(/^\uFEFF/, '');
    } catch {
        return null;
    }
}

function safeChildPath(baseDir: string, relFile: string): string | null {
    const clean = relFile.trim().replace(/\\/g, '/');
    if (!clean || clean.includes('..') || path.isAbsolute(clean)) return null;
    const resolvedBase = path.resolve(baseDir);
    const resolvedTarget = path.resolve(resolvedBase, clean);
    if (!resolvedTarget.startsWith(resolvedBase + path.sep)) return null;
    return resolvedTarget;
}

function normalizeEpochMs(raw: unknown): number | undefined {
    const n = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
    if (!Number.isFinite(n) || n <= 0) return undefined;
    return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
}

function nonNegNumber(raw: unknown): number | undefined {
    const n = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
    return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function stripYamlQuotes(raw: string): string {
    let v = raw.trim();
    for (let pass = 0; pass < 3; pass++) {
        if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) {
            try {
                const parsed = JSON.parse(v);
                if (typeof parsed === 'string') {
                    v = parsed.trim();
                    continue;
                }
            } catch {
                // Fall back to manual unescape.
            }
            v = v.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
            continue;
        }
        if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) {
            v = v.slice(1, -1).replace(/''/g, "'").trim();
            continue;
        }
        // Clean stray backslash-escaped outer quotes left by some panel Content-Disposition headers
        if (/^\\+["']/.test(v) || /["']?\\+$/.test(v)) {
            v = v.replace(/^\\+["']?/, '').replace(/["']?\\+$/, '').trim();
            continue;
        }
        break;
    }
    return v;
}

interface ParsedClashMetaItem {
    uid?: string;
    id?: string;
    type?: string;
    name?: string;
    file?: string;
    url?: string;
    updated?: number;
    upload?: number;
    download?: number;
    total?: number;
    expire?: number;
}

/**
 * Lightweight, dependency-free parser for Clash Verge / Clash Nyanpasu /
 * Mihomo Party / Clash for Windows YAML profile index files (`profiles.yaml`,
 * `profile.yaml`, `list.yml`).
 */
export function parseClashProfilesIndexYaml(rawText: string): ParsedClashMetaItem[] {
    const lines = rawText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n');
    const items: ParsedClashMetaItem[] = [];
    let inItems = false;
    let listIndent = -1;
    let current: ParsedClashMetaItem | null = null;
    let inExtra = false;
    let extraIndent = -1;
    let skippingNested = false;
    let skipIndent = -1;

    // Support both `items:\n- ...` (Clash Verge / Mihomo Party) and bare root list `- ...` (CFW `list.yml`)
    const firstNonEmpty = lines.find((l) => l.trim() && !l.trim().startsWith('#'))?.trim() ?? '';
    if (firstNonEmpty.startsWith('- ')) {
        inItems = true;
    }

    const flush = () => {
        if (current && (current.url || current.file || current.id || current.uid)) {
            items.push(current);
        }
        current = null;
        inExtra = false;
        extraIndent = -1;
        skippingNested = false;
        skipIndent = -1;
    };

    const assignField = (target: ParsedClashMetaItem, key: string, rawVal: string, isExtra: boolean) => {
        const val = stripYamlQuotes(rawVal);
        if (!val || val === 'null' || val === '~') return;
        if (isExtra) {
            if (key === 'upload') target.upload = nonNegNumber(val);
            else if (key === 'download') target.download = nonNegNumber(val);
            else if (key === 'total') target.total = nonNegNumber(val);
            else if (key === 'expire') target.expire = normalizeEpochMs(val);
            return;
        }
        if (key === 'uid') target.uid = val;
        else if (key === 'id') target.id = val;
        else if (key === 'type') target.type = val.toLowerCase();
        else if (key === 'name' || key === 'desc') {
            if (!target.name || key === 'name') target.name = val;
        } else if (key === 'file' || key === 'time') {
            if (key === 'file') target.file = val;
        } else if (key === 'url') target.url = val;
        else if (key === 'updated') target.updated = normalizeEpochMs(val);
    };

    for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const indent = rawLine.search(/\S/);

        if (!inItems) {
            if (indent === 0 && /^(?:items|files)\s*:\s*$/.test(trimmed)) {
                inItems = true;
            }
            continue;
        }

        if (indent === 0 && !trimmed.startsWith('-')) {
            flush();
            break;
        }

        if (trimmed.startsWith('- ') && (listIndent < 0 || indent <= listIndent)) {
            flush();
            listIndent = indent;
            current = {};
            const afterDash = trimmed.slice(2).trim();
            const colon = afterDash.indexOf(':');
            if (colon > 0) {
                assignField(current, afterDash.slice(0, colon).trim(), afterDash.slice(colon + 1).trim(), false);
            }
            continue;
        }

        if (!current) continue;

        if (skippingNested) {
            if (indent > skipIndent) continue;
            skippingNested = false;
            skipIndent = -1;
        }

        if (inExtra) {
            if (indent > extraIndent) {
                const colon = trimmed.indexOf(':');
                if (colon > 0) {
                    assignField(current, trimmed.slice(0, colon).trim(), trimmed.slice(colon + 1).trim(), true);
                }
                continue;
            }
            inExtra = false;
            extraIndent = -1;
        }

        if (trimmed.startsWith('- ')) {
            // Nested list item (e.g. `selected:\n  - name: ...`) - ignore.
            continue;
        }

        const colon = trimmed.indexOf(':');
        if (colon <= 0) continue;
        const key = trimmed.slice(0, colon).trim();
        const valRaw = trimmed.slice(colon + 1).trim();

        if (!valRaw) {
            if (key === 'extra') {
                inExtra = true;
                extraIndent = indent;
            } else {
                skippingNested = true;
                skipIndent = indent;
            }
            continue;
        }
        assignField(current, key, valRaw, false);
    }
    flush();
    return items;
}

/**
 * Convert a Sing-Box / Hiddify JSON config (`outbounds[]`) into Clash YAML
 * lines and validate through `parseSubscriptionPayload`.
 */
export function parseSingBoxOutboundsJson(rawJson: string): NormalizedProxyNode[] {
    let parsed: unknown;
    try {
        parsed = JSON.parse(rawJson);
    } catch {
        return [];
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    const outbounds = (parsed as { outbounds?: unknown }).outbounds;
    if (!Array.isArray(outbounds)) return [];

    const yamlLines: string[] = ['proxies:'];
    let added = 0;

    for (const raw of outbounds) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const ob = raw as Record<string, unknown>;
        const rawType = typeof ob.type === 'string' ? ob.type.toLowerCase() : '';
        const server = typeof ob.server === 'string' ? ob.server.trim() : '';
        const port = typeof ob.server_port === 'number' ? ob.server_port : Number(ob.server_port);
        if (!server || !Number.isInteger(port) || port < 1 || port > 65535) continue;

        const mappedType = rawType === 'shadowsocks'
            ? 'ss'
            : rawType === 'socks'
                ? 'socks5'
                : ['vless', 'vmess', 'trojan', 'hysteria2', 'tuic', 'http'].includes(rawType)
                    ? rawType
                    : null;
        if (!mappedType) continue;

        const tag = typeof ob.tag === 'string' && ob.tag.trim() ? ob.tag.trim() : `${mappedType.toUpperCase()} ${server}:${port}`;
        const entry: Record<string, unknown> = {
            name: tag,
            type: mappedType,
            server,
            port,
        };

        if (typeof ob.uuid === 'string') entry.uuid = ob.uuid;
        if (typeof ob.password === 'string') entry.password = ob.password;
        if (typeof ob.username === 'string') entry.username = ob.username;
        if (typeof ob.method === 'string') entry.cipher = ob.method;
        if (typeof ob.security === 'string' && mappedType === 'vmess') entry.cipher = ob.security;
        if (typeof ob.alter_id === 'number') entry.alterId = ob.alter_id;
        if (typeof ob.flow === 'string' && ob.flow) entry.flow = ob.flow;
        if (typeof ob.congestion_control === 'string') entry['congestion-control'] = ob.congestion_control;

        const tls = ob.tls && typeof ob.tls === 'object' ? (ob.tls as Record<string, unknown>) : null;
        if (tls?.enabled === true) {
            entry.tls = true;
            if (typeof tls.server_name === 'string' && tls.server_name) {
                if (mappedType === 'trojan' || mappedType === 'hysteria2' || mappedType === 'tuic') {
                    entry.sni = tls.server_name;
                } else {
                    entry.servername = tls.server_name;
                }
            }
            if (tls.insecure === true) entry['skip-cert-verify'] = true;
            if (Array.isArray(tls.alpn) && tls.alpn.length > 0) {
                entry.alpn = tls.alpn.filter((a): a is string => typeof a === 'string');
            }
            const utls = tls.utls && typeof tls.utls === 'object' ? (tls.utls as Record<string, unknown>) : null;
            if (utls?.enabled === true && typeof utls.fingerprint === 'string' && utls.fingerprint) {
                entry['client-fingerprint'] = utls.fingerprint;
            }
            const reality = tls.reality && typeof tls.reality === 'object' ? (tls.reality as Record<string, unknown>) : null;
            if (reality?.enabled === true && typeof reality.public_key === 'string') {
                const ro: Record<string, unknown> = { 'public-key': reality.public_key };
                if (typeof reality.short_id === 'string' && reality.short_id) ro['short-id'] = reality.short_id;
                entry['reality-opts'] = ro;
            }
        }

        const obfs = ob.obfs && typeof ob.obfs === 'object' ? (ob.obfs as Record<string, unknown>) : null;
        if (obfs && typeof obfs.type === 'string') {
            entry.obfs = obfs.type;
            if (typeof obfs.password === 'string') entry['obfs-password'] = obfs.password;
        }

        const transport = ob.transport && typeof ob.transport === 'object' ? (ob.transport as Record<string, unknown>) : null;
        if (transport && typeof transport.type === 'string') {
            const tType = transport.type.toLowerCase();
            if (tType === 'ws' || tType === 'httpupgrade') {
                entry.network = 'ws';
                const wsOpts: Record<string, unknown> = {
                    path: typeof transport.path === 'string' && transport.path ? transport.path : '/',
                };
                if (tType === 'httpupgrade') wsOpts['v2ray-http-upgrade'] = true;
                if (transport.headers && typeof transport.headers === 'object') {
                    wsOpts.headers = transport.headers;
                } else if (typeof transport.host === 'string' && transport.host) {
                    wsOpts.headers = { Host: transport.host };
                }
                entry['ws-opts'] = wsOpts;
            } else if (tType === 'grpc' && typeof transport.service_name === 'string') {
                entry.network = 'grpc';
                entry['grpc-opts'] = { 'grpc-service-name': transport.service_name };
            }
        }

        yamlLines.push(`  - ${JSON.stringify(entry)}`);
        added++;
    }

    if (added === 0) return [];
    return parseSubscriptionPayload(yamlLines.join('\n')).nodes;
}

function candidateId(client: string, sourceKey: string): string {
    const hash = createHash('sha256').update(`${client}|${sourceKey}`).digest('hex').slice(0, 14);
    return `ext-${hash}`;
}

function inlineKey(nodes: NormalizedProxyNode[]): string {
    const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
        : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value)
            .sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)])) : value;
    return createHash('sha256').update(JSON.stringify(nodes.map(n => JSON.stringify(canonical(n.mihomo))).sort())).digest('hex');
}

function deriveUrlName(url: string, fallback: string): string {
    try {
        return new URL(url).hostname || fallback;
    } catch {
        return fallback;
    }
}

async function scanClashIndexClient(
    clientName: string,
    indexFile: string,
    profilesDir: string,
    out: DiscoveredClientProfile[],
): Promise<void> {
    const rawIndex = await readRegularFileBounded(indexFile);
    if (!rawIndex) return;
    const items = parseClashProfilesIndexYaml(rawIndex);

    for (const item of items) {
        if (out.length >= MAX_PROFILES) break;
        // Skip Clash Verge helper items (merge, script, rules, proxies-override, groups)
        if (item.type && item.type !== 'remote' && item.type !== 'local') continue;

        const fileRel = item.file || (item.id || item.uid ? `${item.id || item.uid}.yaml` : undefined);
        const filePath = fileRel ? safeChildPath(profilesDir, fileRel) : null;
        const cachedYaml = filePath ? await readRegularFileBounded(filePath) : null;
        const parsedNodes = cachedYaml ? parseSubscriptionPayload(cachedYaml).nodes : [];

        const url = item.url?.trim() ?? '';
        const isValidUrl = /^https?:\/\/[^\s]+$/i.test(url);

        if (isValidUrl) {
            const label = (item.name?.trim() || deriveUrlName(url, clientName)).slice(0, 120);
            out.push({
                id: candidateId(clientName, url),
                client: clientName,
                name: label,
                sourceType: 'url',
                rawSource: url,
                maskedSource: maskSubscriptionSource(url, 'url'),
                nodes: parsedNodes,
                needsFetch: parsedNodes.length === 0,
                ...(item.upload !== undefined ? { uploadBytes: item.upload } : {}),
                ...(item.download !== undefined ? { downloadBytes: item.download } : {}),
                ...(item.total !== undefined ? { totalBytes: item.total } : {}),
                ...(item.expire !== undefined ? { expireAt: item.expire } : {}),
                ...(item.updated !== undefined ? { updatedAt: item.updated } : {}),
            });
        } else if (parsedNodes.length > 0 && cachedYaml) {
            const label = (item.name?.trim() || `${clientName} (${parsedNodes.length})`).slice(0, 120);
            out.push({
                id: candidateId(clientName, `${fileRel ?? label}:${inlineKey(parsedNodes)}`),
                client: clientName,
                name: label,
                sourceType: 'inline',
                rawSource: cachedYaml,
                maskedSource: `${clientName} · ${path.basename(fileRel ?? 'profile.yaml')}`,
                nodes: parsedNodes,
                needsFetch: false,
                ...(item.updated !== undefined ? { updatedAt: item.updated } : {}),
            });
        }
    }
}

async function scanFlClash(baseDir: string, out: DiscoveredClientProfile[]): Promise<void> {
    const raw = await readRegularFileBounded(path.join(baseDir, 'config.json'));
    if (!raw) return;
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return;
    }
    const profiles = (parsed as { profiles?: unknown })?.profiles;
    if (!Array.isArray(profiles)) return;

    const profilesDir = path.join(baseDir, 'profiles');
    for (const p of profiles) {
        if (out.length >= MAX_PROFILES) break;
        if (!p || typeof p !== 'object') continue;
        const rec = p as Record<string, unknown>;
        const id = typeof rec.id === 'string' || typeof rec.id === 'number' ? String(rec.id).trim() : '';
        const label = typeof rec.label === 'string' ? rec.label.trim() : '';
        const url = typeof rec.url === 'string' ? rec.url.trim() : '';
        const filePath = id ? safeChildPath(profilesDir, `${id}.yaml`) : null;
        const cachedYaml = filePath ? await readRegularFileBounded(filePath) : null;
        const nodes = cachedYaml ? parseSubscriptionPayload(cachedYaml).nodes : [];
        const info = rec.subscriptionInfo && typeof rec.subscriptionInfo === 'object'
            ? (rec.subscriptionInfo as Record<string, unknown>)
            : null;
        const isValidUrl = /^https?:\/\/[^\s]+$/i.test(url);

        if (isValidUrl) {
            out.push({
                id: candidateId('FlClash', url),
                client: 'FlClash',
                name: (label || deriveUrlName(url, 'FlClash')).slice(0, 120),
                sourceType: 'url',
                rawSource: url,
                maskedSource: maskSubscriptionSource(url, 'url'),
                nodes,
                needsFetch: nodes.length === 0,
                ...(nonNegNumber(info?.upload) !== undefined ? { uploadBytes: nonNegNumber(info?.upload) } : {}),
                ...(nonNegNumber(info?.download) !== undefined ? { downloadBytes: nonNegNumber(info?.download) } : {}),
                ...(nonNegNumber(info?.total) !== undefined ? { totalBytes: nonNegNumber(info?.total) } : {}),
                ...(normalizeEpochMs(info?.expire) !== undefined ? { expireAt: normalizeEpochMs(info?.expire) } : {}),
            });
        } else if (nodes.length > 0 && cachedYaml) {
            out.push({
                id: candidateId('FlClash', `${id || label}:${inlineKey(nodes)}`),
                client: 'FlClash',
                name: (label || `FlClash (${nodes.length})`).slice(0, 120),
                sourceType: 'inline',
                rawSource: cachedYaml,
                maskedSource: `FlClash · ${id || 'profile'}.yaml`,
                nodes,
                needsFetch: false,
            });
        }
    }
}

async function scanNekorayGroups(clientName: string, groupsDir: string, out: DiscoveredClientProfile[]): Promise<void> {
    let entries: string[];
    try {
        entries = await readdir(groupsDir);
    } catch {
        return;
    }
    for (const file of entries) {
        if (out.length >= MAX_PROFILES) break;
        if (!file.endsWith('.json')) continue;
        const raw = await readRegularFileBounded(path.join(groupsDir, file));
        if (!raw) continue;
        try {
            const obj = JSON.parse(raw) as Record<string, unknown>;
            const url = typeof obj.url === 'string' ? obj.url.trim() : '';
            if (!/^https?:\/\/[^\s]+$/i.test(url)) continue;
            const name = typeof obj.name === 'string' && obj.name.trim()
                ? obj.name.trim()
                : deriveUrlName(url, clientName);
            out.push({
                id: candidateId(clientName, url),
                client: clientName,
                name: name.slice(0, 120),
                sourceType: 'url',
                rawSource: url,
                maskedSource: maskSubscriptionSource(url, 'url'),
                nodes: [],
                needsFetch: true,
            });
        } catch {
            // Skip malformed group JSON.
        }
    }
}

async function scanV2rayNConfig(dir: string, out: DiscoveredClientProfile[]): Promise<void> {
    if (!(await lstat(dir).catch(() => null))?.isDirectory()) return;
    const groups = await readV2rayDatabase(path.join(dir, 'guiNDB.db'));
    const raw = await readRegularFileBounded(path.join(dir, 'guiNConfig.json'));
    if (raw) {
        try {
            const json = JSON.parse(raw);
            const subs = json.subItem ?? json.SubItem;
            const profiles = json.vmess ?? json.Vmess ?? json.profileItem ?? json.ProfileItem;
            groups.push(...v2rayProfiles(Array.isArray(subs) ? subs : [], Array.isArray(profiles) ? profiles : []));
        } catch { /* Older JSON may be missing or malformed alongside a valid database. */ }
    }
    for (const group of groups) {
        if (out.length >= MAX_PROFILES) break;
        const url = /^https?:\/\/[^\s]+$/i.test(group.url ?? '') ? group.url : '';
        const inline = group.links.join('\n');
        const nodes = inline ? parseSubscriptionPayload(inline).nodes : [];
        if (!url && !nodes.length) continue;
        out.push({
            id: candidateId('v2rayN', url || inline),
            client: 'v2rayN',
            name: (group.name || deriveUrlName(url, 'v2rayN')).slice(0, 120),
            sourceType: url ? 'url' : 'inline',
            rawSource: url || inline,
            maskedSource: url ? maskSubscriptionSource(url, 'url') : 'v2rayN',
            nodes, needsFetch: !nodes.length,
        });
    }
}

async function scanHiddifyDir(baseDir: string, out: DiscoveredClientProfile[]): Promise<void> {
    for (const filename of ['current-config.json', 'config.json']) {
        if (out.length >= MAX_PROFILES) break;
        const raw = await readRegularFileBounded(path.join(baseDir, filename));
        if (!raw) continue;
        const nodes = parseSingBoxOutboundsJson(raw);
        if (nodes.length === 0) continue;
        // Serialize back to safe Clash YAML lines for inline storage
        const yamlPayload = [
            'proxies:',
            ...nodes.map((n) => `  - ${JSON.stringify({ ...n.mihomo, name: n.name })}`),
        ].join('\n');
        out.push({
            id: candidateId('Hiddify', `${filename}:${inlineKey(nodes)}`),
            client: 'Hiddify',
            name: `Hiddify (${nodes.length})`,
            sourceType: 'inline',
            rawSource: yamlPayload,
            maskedSource: `Hiddify · ${filename}`,
            nodes,
            needsFetch: false,
        });
        break; // Prefer current-config.json over config.json
    }
}

async function scanStandaloneYaml(clientName: string, yamlFile: string, out: DiscoveredClientProfile[]): Promise<void> {
    if (out.length >= MAX_PROFILES) return;
    const raw = await readRegularFileBounded(yamlFile);
    if (!raw) return;
    const parsed = parseSubscriptionPayload(raw);
    if (parsed.nodes.length === 0) return;
    out.push({
        id: candidateId(clientName, `${yamlFile}:${inlineKey(parsed.nodes)}`),
        client: clientName,
        name: `${clientName} (${parsed.nodes.length})`,
        sourceType: 'inline',
        rawSource: raw,
        maskedSource: `${clientName} · ${path.basename(yamlFile)}`,
        nodes: parsed.nodes,
        needsFetch: false,
    });
}

function clientConfigRoots(opts: DiscoverClientOptions): {
    home: string;
    dataRoots: string[];
    configRoots: string[];
} {
    const platform = opts.platform ?? process.platform;
    const home = opts.homeDir ?? os.homedir();
    if (platform === 'darwin') {
        const appSupport = opts.appDataDir ?? path.join(home, 'Library', 'Application Support');
        return {
            home,
            dataRoots: [appSupport],
            configRoots: [appSupport, path.join(home, '.config')],
        };
    }
    if (platform === 'win32') {
        const roaming = opts.appDataDir ?? process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming');
        const local = opts.localAppDataDir ?? process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local');
        return {
            home,
            dataRoots: [roaming, local],
            configRoots: [roaming, local, path.join(home, '.config')],
        };
    }
    const xdgData = opts.appDataDir ?? process.env.XDG_DATA_HOME ?? path.join(home, '.local', 'share');
    const xdgConfig = process.env.XDG_CONFIG_HOME ?? path.join(home, '.config');
    return {
        home,
        dataRoots: [xdgData, xdgConfig],
        configRoots: [xdgConfig, xdgData],
    };
}

/**
 * Scan standard read-only locations for installed proxy clients and return
 * deduplicated, validated subscription/config candidates.
 */
export async function discoverExternalClientSubscriptions(
    opts: DiscoverClientOptions = {},
): Promise<DiscoveredClientProfile[]> {
    const { home, dataRoots, configRoots } = clientConfigRoots(opts);
    const discovered: DiscoveredClientProfile[] = [];
    const uniqueRoots = opts.clientFolder ? [] : [...new Set([...dataRoots, ...configRoots])];
    if (opts.clientFolder) {
        const dir = opts.clientFolder;
        if (!(await lstat(dir).catch(() => null))?.isDirectory()) return [];
        await scanV2rayNConfig(dir, discovered);
        await scanV2rayNConfig(path.join(dir, 'guiConfigs'), discovered);
        await scanClashIndexClient('Clash', path.join(dir, 'profiles.yaml'), path.join(dir, 'profiles'), discovered);
        await scanClashIndexClient('Clash', path.join(dir, 'profiles', 'list.yml'), path.join(dir, 'profiles'), discovered);
        await scanClashIndexClient('Mihomo Party', path.join(dir, 'profiles', 'profile.yaml'), path.join(dir, 'profiles'), discovered);
        await scanFlClash(dir, discovered);
        await scanNekorayGroups('Nekoray', path.join(dir, 'config', 'groups'), discovered);
        await scanNekorayGroups('Nekoray', path.join(dir, 'groups'), discovered);
        await scanClashIndexClient('Clash for Windows', path.join(dir, 'list.yml'), dir, discovered);
        await scanClashIndexClient('Mihomo Party', path.join(dir, 'profile.yaml'), dir, discovered);
        await scanHiddifyDir(dir, discovered);
        await scanStandaloneYaml('Mihomo', path.join(dir, 'config.yaml'), discovered);
    }

    for (const root of uniqueRoots) {
        // 1. Clash Verge / Clash Verge Rev
        for (const folder of ['io.github.clash-verge-rev.clash-verge-rev', 'clash-verge']) {
            const dir = path.join(root, folder);
            await scanClashIndexClient('Clash Verge', path.join(dir, 'profiles.yaml'), path.join(dir, 'profiles'), discovered);
        }

        // 2. Mihomo Party / Clash Party
        for (const folder of ['mihomo-party', 'clash-party']) {
            const profilesDir = path.join(root, folder, 'profiles');
            await scanClashIndexClient('Mihomo Party', path.join(profilesDir, 'profile.yaml'), profilesDir, discovered);
        }

        // 3. Clash Nyanpasu
        for (const folder of ['clash-nyanpasu', 'io.github.clash-nyanpasu.clash-nyanpasu']) {
            const dir = path.join(root, folder);
            await scanClashIndexClient('Clash Nyanpasu', path.join(dir, 'profiles.yaml'), path.join(dir, 'profiles'), discovered);
        }

        // 4. FlClash
        for (const folder of ['com.follow.clash', 'FlClash', 'com.follow.clash/FlClash']) {
            await scanFlClash(path.join(root, folder), discovered);
        }

        // 5. Nekoray / Nekobox / Throne
        for (const [label, folder] of [['Nekoray', 'nekoray'], ['Nekobox', 'nekobox'], ['Throne', 'throne']] as const) {
            await scanNekorayGroups(label, path.join(root, folder, 'config', 'groups'), discovered);
            await scanNekorayGroups(label, path.join(root, folder, 'groups'), discovered);
        }

        // 6. v2rayN
        for (const folder of ['v2rayN', 'v2rayn', 'Programs/v2rayN']) {
            await scanV2rayNConfig(path.join(root, folder, 'guiConfigs'), discovered);
        }

        // 7. Hiddify Desktop
        for (const folder of ['app.hiddify.com', 'hiddify', 'Hiddify']) {
            await scanHiddifyDir(path.join(root, folder), discovered);
        }
    }

    if (!opts.clientFolder) {
        await scanV2rayNConfig(path.join(home, 'v2rayN', 'guiConfigs'), discovered);
        for (const root of new Set([...configRoots, path.join(home, '.config')])) {
            const cfwProfiles = path.join(root, 'clash', 'profiles');
            await scanClashIndexClient('Clash for Windows', path.join(cfwProfiles, 'list.yml'), cfwProfiles, discovered);
            await scanStandaloneYaml('Mihomo CLI', path.join(root, 'mihomo', 'config.yaml'), discovered);
            await scanStandaloneYaml('Clash CLI', path.join(root, 'clash', 'config.yaml'), discovered);
        }
    }

    // Deduplicate across duplicate config roots (prefer entries with pre-parsed nodes)
    const deduped = new Map<string, DiscoveredClientProfile>();
    for (const item of discovered) {
        const key = item.sourceType === 'url'
            ? `url:${item.rawSource}`
            : `nodes:${inlineKey(item.nodes)}`;
        const existing = deduped.get(key);
        if (!existing || item.nodes.length > existing.nodes.length) {
            deduped.set(key, item);
        }
    }

    return [...deduped.values()].slice(0, MAX_PROFILES);
}
