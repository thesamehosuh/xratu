import { readBoundedFile } from '../tooling/boundedRead';
import { lstat, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isIP } from 'node:net';

type Row = Record<string, string>;
type Table = 'SubItem' | 'ProfileItem';

function fields(value: unknown): Row {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).flatMap(([key, val]) =>
        ['number', 'boolean', 'string', 'bigint'].includes(typeof val) ? [[key.toLowerCase(), String(val).trim()]] : []));
}

function parseExtra(json?: string): Row {
    try { return json ? fields(JSON.parse(json)) : {}; } catch { return {}; }
}

// Convert only supported outbound fields to share links. All links pass through
// the same parser and private-address guards as pasted subscriptions.
function shareLink(row: Row): string | undefined {
    const type = Number(row.configtype);
    const server = row.address?.replace(/^\[|\]$/g, '');
    const port = Number(row.port);
    if (!server || !Number.isInteger(port) || port < 1 || port > 65535) return;
    if (!isIP(server) && !/^[a-z0-9._-]+$/i.test(server)) return;
    const host = (isIP(server) === 6 ? '[' + server + ']' : server) + ':' + port;
    const extra = parseExtra(row.protoextra);
    const transport = parseExtra(row.transportextra);
    const secret = row.password || row.id || '';
    const name = '#' + encodeURIComponent(row.remarks || 'v2rayN');
    const net = row.network || 'tcp';
    const reqHost = transport.host || row.requesthost;
    const route = transport.grpcservicename || transport.path || transport.servicename || row.path;
    if (type === 4 || type === 10) {
        const user = row.username || row.id || '';
        const password = row.password || row.security || '';
        const auth = user ? encodeURIComponent(user) + ':' + encodeURIComponent(password) + '@' : '';
        return (type === 4 ? 'socks5' : row.streamsecurity === 'tls' ? 'https' : 'http') + '://' + auth + host + name;
    }
    if (!secret) return;
    if (type === 1) {
        return 'vmess://' + Buffer.from(JSON.stringify({
            ps: row.remarks, add: server, port, id: secret, aid: extra.alterid || row.alterid,
            scy: extra.vmesssecurity || row.security || 'auto', net, type: transport.rawheadertype || row.headertype, host: reqHost,
            path: route, tls: row.streamsecurity, sni: row.sni, fp: row.fingerprint,
            alpn: row.alpn, allowInsecure: row.allowinsecure,
        })).toString('base64');
    }
    if (type === 3) {
        const cipher = extra.ssmethod || row.security;
        if (!cipher) return;
        return 'ss://' + Buffer.from(cipher + ':' + secret).toString('base64url') + '@' + host + name;
    }
    const protocol = ({ 5: 'vless', 6: 'trojan', 7: 'hysteria2', 8: 'tuic' } as Record<number, string>)[type];
    if (!protocol) return;
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries({
        type: net, host: reqHost, path: route, serviceName: net === 'grpc' ? route : '',
        security: row.streamsecurity, sni: row.sni, fp: row.fingerprint, pbk: row.publickey,
        sid: row.shortid, alpn: row.alpn, flow: extra.flow || row.flow, insecure: row.allowinsecure,
        mode: transport.xhttpmode, extra: transport.xhttpextra || row.extra, mport: extra.ports || row.ports,
        obfs: extra.salamanderpass ? 'salamander' : extra.obfs, 'obfs-password': extra.salamanderpass || extra.obfspassword,
        up: extra.upmbps, down: extra.downmbps, 'hop-interval': extra.hopinterval,
        congestion_control: extra.congestioncontrol,
    })) if (v) params.set(k, v);
    const auth = type === 8 ? encodeURIComponent(row.username || row.id || '') + ':' + encodeURIComponent(row.password || row.security || '')
        : encodeURIComponent(secret);
    return protocol + '://' + auth + '@' + host + '?' + params + name;
}

export function v2rayProfiles(subscriptions: unknown[], profiles: unknown[]) {
    const groups = new Map<string, { name: string; url: string; links: string[] }>();
    for (const item of subscriptions) {
        const sub = fields(item);
        if (!sub.id && !sub.url) continue;
        groups.set(sub.id || sub.url, { name: sub.remarks, url: sub.url, links: [] });
    }
    for (const item of profiles) {
        const row = fields(item);
        let link: string | undefined;
        try { link = shareLink(row); } catch { continue; }
        if (!link) continue;
        const id = row.subid || '';
        let group = groups.get(id);
        if (!group) {
            group = { name: 'v2rayN', url: '', links: [] };
            groups.set(id, group);
        }
        group.links.push(link);
    }
    return [...groups.values()];
}

/** Read a private snapshot so even SQLite WAL sidecars in the client directory stay untouched. */
export async function readV2rayDatabase(file: string) {
    const stat = await lstat(file).catch(() => null);
    if (!stat?.isFile() || !stat.size || stat.size > 64 * 1024 * 1024) return [];
    let dir: string | undefined;
    try {
        const limit = 64 * 1024 * 1024;
        const read = async (target: string) => {
            try {
                const bytes = await readBoundedFile(target, limit, true);
                if (bytes.length > limit) throw new Error('Database snapshot exceeds limit');
                return bytes;
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT' && target.endsWith('-wal')) return Buffer.alloc(0);
                throw error;
            }
        };
        let data: Buffer | undefined, wal: Buffer | undefined;
        // Accept only matching generations. A busy client can be rescanned later.
        for (let attempt = 0; attempt < 3; attempt++) {
            const main = await read(file), journal = await read(file + '-wal');
            if (main.equals(await read(file)) && journal.equals(await read(file + '-wal'))) {
                data = main; wal = journal; break;
            }
        }
        if (!data || !wal) return [];
        dir = await mkdtemp(path.join(tmpdir(), 'xratu-v2ray-'));
        const snapshot = path.join(dir, 'profiles.db');
        await writeFile(snapshot, data, { mode: 0o600 });
        if (wal.length) await writeFile(snapshot + '-wal', wal, { mode: 0o600 });
        const { DatabaseSync } = await import('node:sqlite');
        const db = new DatabaseSync(snapshot, { readOnly: true, allowExtension: false });
        try {
            db.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON');
            const rows = (table: Table) => {
                if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=? COLLATE NOCASE AND sql LIKE 'CREATE TABLE %'").get(table)) return [];
                const query = db.prepare('SELECT * FROM ' + table + ' LIMIT 10000');
                query.setReadBigInts(true);
                return query.all();
            };
            return v2rayProfiles(rows('SubItem'), rows('ProfileItem'));
        } finally {
            db.close();
        }
    } catch {
        return [];
    } finally {
        if (dir) await rm(dir, { recursive: true, force: true });
    }
}
