import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
    inferNodeRegion,
    maskSubscriptionSource,
    parseSubscriptionPayload,
    parseSubscriptionUserinfo,
} from '../out/network/subscriptionParser.js';
import {
    discoverExternalClientSubscriptions,
    parseClashProfilesIndexYaml,
    parseSingBoxOutboundsJson,
} from '../out/network/clientImporter.js';
import {
    buildMuxProxyUrl,
    generateBootstrapMihomoConfig,
    generateMihomoConfig,
    muxUserForNode,
} from '../out/network/mihomoConfig.js';
import {
    filterSafeOsDnsServers,
    isLikelyVpnTunnelInterface,
    parseDarwinDefaultRoutes,
    parseLinuxMainDefaultRoutes,
    parseWindowsDefaultRoutes,
    pickPhysicalUplinkFromInterfaces,
} from '../out/network/uplinkInterface.js';
import {
    buildOpenCodeProbeRequest,
    classifyGeoBlockRotatableError,
    classifyOpenCodeProbeResponse,
    classifyOpenCodeRotatableError,
    normalizeOpenCodeModelSlug,
    parseOpenCodeResetTimeMs,
    ProxyReputationStore,
    runSmartNodeHunt,
} from '../out/network/smartHunter.js';
import { parseCliEngineLine } from '../out/engines/cliEngines.js';
import {
    BUILTIN_SKILL_PREFIX,
    deleteSkillDir,
    discoverSkills,
    isKnownSkillsPath,
    readSkillBody,
    readSkillRaw,
    saveSkillContent,
} from '../out/skills.js';
import { assertPublicWebUrl } from '../out/web/desktopWeb.js';

test('subscriptionParser parses VLESS REALITY, VLESS XHTTP+3x-ui extra, VMess, Trojan, SS, Hysteria2, TUIC, Base64 & Clash YAML', () => {
    const validRealityPbk = Buffer.alloc(32, 7).toString('base64url');
    const vlessReality = `vless://11111111-2222-3333-4444-555555555555@de1.example.net:443?encryption=none&flow=xtls-rprx-vision&security=reality&sni=www.microsoft.com&fp=chrome&pbk=${validRealityPbk}&sid=abcd1234&type=tcp#DE%20Frankfurt%20Reality`;
    const badRealityPbk = 'vless://11111111-2222-3333-4444-555555555555@de2.example.net:443?security=reality&sni=www.microsoft.com&pbk=too-short&type=tcp#BadReality';
    const xhttpExtra = encodeURIComponent(JSON.stringify({ xPaddingBytes: '100-1000', noGRPCHeader: false, scMaxEachPostBytes: 1000000 }));
    const vlessXhttp = `vless://22222222-3333-4444-5555-666666666666@nl2.example.net:443?security=tls&sni=cdn.example.net&type=xhttp&host=cdn.example.net&path=%2Fxhttp&mode=auto&extra=${xhttpExtra}#NL%20Amsterdam%20XHTTP`;
    const vmessPayload = Buffer.from(JSON.stringify({
        v: '2',
        ps: 'US New York WS',
        add: 'us1.example.net',
        port: 443,
        id: '33333333-4444-5555-6666-777777777777',
        aid: 0,
        net: 'ws',
        type: 'none',
        host: 'ws.example.net',
        path: '/ws',
        tls: 'tls',
        sni: 'ws.example.net',
    }), 'utf8').toString('base64');
    const vmess = `vmess://${vmessPayload}`;
    const trojan = 'trojan://supersecretpass@fi1.example.net:443?security=tls&sni=fi.example.net&type=grpc&serviceName=grpcSvc#FI%20Helsinki%20Trojan';
    const ss = `ss://${Buffer.from('aes-256-gcm:mySsPassword', 'utf8').toString('base64')}@fr1.example.net:8388#FR%20Paris%20SS`;
    const hy2 = 'hy2://hy2pass@uk1.example.net:443?obfs=salamander&obfs-password=salpass&sni=uk.example.net&insecure=0#UK%20London%20Hy2';
    const tuic = 'tuic://44444444-5555-6666-7777-888888888888:tuicpass@jp1.example.net:443?congestion_control=bbr&alpn=h3&sni=jp.example.net#JP%20Tokyo%20TUIC';
    const privateBlocked = 'vless://aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee@127.0.0.1:443#LocalLoopbackBlocked';
    const rfc1918Blocked = 'trojan://secret@192.168.1.10:443#PrivateLanBlocked';

    const multiPlain = [vlessReality, vlessXhttp, vmess, trojan, ss, hy2, tuic, privateBlocked, rfc1918Blocked, badRealityPbk].join('\n');
    const plainRes = parseSubscriptionPayload(multiPlain);
    assert.equal(plainRes.format, 'uri-plain');
    assert.equal(plainRes.nodes.length, 7);
    assert.equal(plainRes.skipped.length, 3);
    assert.ok(plainRes.skipped.filter((s) => /private/i.test(s.reason)).length === 2);
    assert.ok(plainRes.skipped.some((s) => /public-key/i.test(s.reason)));

    // Verify ASCII safe IDs & region inference
    for (const node of plainRes.nodes) {
        assert.match(node.id, /^xr-n-[a-f0-9]+$/);
        assert.equal(node.mihomo.name, node.id);
    }
    const [nReality, nXhttp, nVmess, nTrojan, nSs, nHy2, nTuic] = plainRes.nodes;
    assert.equal(nReality.protocol, 'vless');
    assert.equal(nReality.region, 'DE');
    assert.equal(nReality.mihomo.flow, 'xtls-rprx-vision');
    assert.deepEqual(nReality.mihomo['reality-opts'], { 'public-key': validRealityPbk, 'short-id': 'abcd1234' });

    assert.equal(nXhttp.protocol, 'vless');
    assert.equal(nXhttp.region, 'NL');
    assert.equal(nXhttp.mihomo.network, 'xhttp');
    assert.ok(nXhttp.mihomo['xhttp-opts']);

    assert.equal(nVmess.protocol, 'vmess');
    assert.equal(nVmess.region, 'US');
    assert.equal(nVmess.mihomo.network, 'ws');

    assert.equal(nTrojan.protocol, 'trojan');
    assert.equal(nTrojan.region, 'FI');
    assert.equal(nTrojan.mihomo.network, 'grpc');

    assert.equal(nSs.protocol, 'ss');
    assert.equal(nSs.region, 'FR');
    assert.equal(nSs.mihomo.cipher, 'aes-256-gcm');

    assert.equal(nHy2.protocol, 'hysteria2');
    assert.equal(nHy2.mihomo.obfs, 'salamander');

    assert.equal(nTuic.protocol, 'tuic');
    assert.equal(nTuic.region, 'JP');

    // Base64-encoded subscription list
    const b64Res = parseSubscriptionPayload(Buffer.from([vlessReality, trojan].join('\n'), 'utf8').toString('base64'));
    assert.equal(b64Res.format, 'uri-base64');
    assert.equal(b64Res.nodes.length, 2);

    // Clash YAML with hostile top-level directives & unknown proxy keys stripped
    const hostileYaml = [
        'external-controller: 0.0.0.0:9090',
        'secret: stolen',
        'tun:',
        '  enable: true',
        'proxies:',
        '  - name: "SG Singapore YAML"',
        '    type: trojan',
        '    server: sg1.example.net',
        '    port: 443',
        '    password: yaml-password',
        '    sni: sg.example.net',
        '    evil-directive: rm -rf /',
        '  - name: "LoopbackYAML"',
        '    type: socks5',
        '    server: 127.0.0.1',
        '    port: 1080',
        'rules:',
        '  - MATCH,REJECT',
    ].join('\n');
    const yamlRes = parseSubscriptionPayload(hostileYaml);
    assert.equal(yamlRes.format, 'clash-yaml');
    assert.equal(yamlRes.nodes.length, 1);
    assert.equal(yamlRes.skipped.length, 1);
    assert.equal(yamlRes.nodes[0].region, 'SG');
    assert.equal(yamlRes.nodes[0].mihomo['evil-directive'], undefined);

    // Clash YAML with quoted `#` in node names, 0-indent alpn list, & base64-encoded Clash YAML
    const hashYaml = [
        'proxies:',
        '  - name: "🇩🇪 Germany #1 Fast"',
        '    type: trojan',
        '    server: de-hash.example.net',
        '    port: 443',
        '    password: pass#with-hash',
        '    alpn:',
        '    - h2',
        '    - http/1.1',
    ].join('\n');
    const hashYamlRes = parseSubscriptionPayload(hashYaml);
    assert.equal(hashYamlRes.format, 'clash-yaml');
    assert.equal(hashYamlRes.nodes.length, 1);
    assert.equal(hashYamlRes.nodes[0].name, '🇩🇪 Germany #1 Fast');
    assert.deepEqual(hashYamlRes.nodes[0].mihomo.alpn, ['h2', 'http/1.1']);

    const b64YamlRes = parseSubscriptionPayload(Buffer.from(hashYaml, 'utf8').toString('base64'));
    assert.equal(b64YamlRes.format, 'clash-yaml');
    assert.equal(b64YamlRes.nodes.length, 1);
    assert.equal(b64YamlRes.nodes[0].name, '🇩🇪 Germany #1 Fast');

    // Malformed percent encoding in credential must never throw URIError
    const rawPercentTrojan = 'trojan://pass%ZZword@de-pct.example.net:443?sni=de-pct.example.net#PctNode';
    const pctRes = parseSubscriptionPayload(rawPercentTrojan);
    assert.equal(pctRes.nodes.length, 1);
    assert.equal(pctRes.nodes[0].mihomo.password, 'pass%ZZword');

    // VMess allowInsecure & httpupgrade transport
    const vmessUpgrade = `vmess://${Buffer.from(JSON.stringify({
        v: '2',
        ps: 'NL Upgrade',
        add: 'nl-up.example.net',
        port: 443,
        id: '55555555-6666-7777-8888-999999999999',
        aid: 0,
        net: 'httpupgrade',
        host: 'up.example.net',
        path: '/up',
        tls: 'tls',
        allowInsecure: true,
    }), 'utf8').toString('base64')}`;
    const vmessUpRes = parseSubscriptionPayload(vmessUpgrade);
    assert.equal(vmessUpRes.nodes.length, 1);
    assert.equal(vmessUpRes.nodes[0].mihomo['skip-cert-verify'], true);
    assert.equal(vmessUpRes.nodes[0].mihomo.network, 'ws');
    assert.equal(vmessUpRes.nodes[0].mihomo['ws-opts']['v2ray-http-upgrade'], true);

    // Performance options preserved: WS ?ed=2048 early data, Hy2 up/down/fast-open, TUIC reduce-rtt, Clash YAML smux/up/down
    const perfRes = parseSubscriptionPayload([
        'vless://11111111-2222-3333-4444-555555555555@ws-fast.example.net:443?security=tls&type=ws&host=cdn.example.net&path=%2Fws%3Fed%3D2048&packetEncoding=xudp#WSFast',
        'hy2://pw@hy2-fast.example.net:443?up=100&down=500&fast-open=1&sni=hy2-fast.example.net#Hy2Fast',
        'tuic://44444444-5555-6666-7777-888888888888:pw@tuic-fast.example.net:443?reduce_rtt=1&fast_open=1&sni=tuic-fast.example.net#TuicFast',
    ].join('\n'));
    assert.equal(perfRes.nodes.length, 3);
    assert.equal(perfRes.nodes[0].mihomo['packet-encoding'], 'xudp');
    assert.equal(perfRes.nodes[0].mihomo['ws-opts'].path, '/ws');
    assert.equal(perfRes.nodes[0].mihomo['ws-opts']['max-early-data'], 2048);
    assert.equal(perfRes.nodes[0].mihomo['ws-opts']['early-data-header-name'], 'Sec-WebSocket-Protocol');
    assert.equal(perfRes.nodes[1].mihomo.up, '100 Mbps');
    assert.equal(perfRes.nodes[1].mihomo.down, '500 Mbps');
    assert.equal(perfRes.nodes[1].mihomo['fast-open'], true);
    assert.equal(perfRes.nodes[2].mihomo['reduce-rtt'], true);
    assert.equal(perfRes.nodes[2].mihomo['fast-open'], true);

    // Subscription-Userinfo & masking
    const usage = parseSubscriptionUserinfo('upload=1048576; download=2097152; total=10737418240; expire=1900000000');
    assert.deepEqual(usage, {
        upload: 1048576,
        download: 2097152,
        total: 10737418240,
        expire: 1900000000 * 1000,
    });
    const maskedUrl = maskSubscriptionSource('https://sub.panel.example/sub/super-secret-token-12345?flag=1', 'url');
    assert.ok(!maskedUrl.includes('super-secret-token-12345'));
    assert.ok(maskedUrl.startsWith('https://sub.panel.example/'));
    const maskedInline = maskSubscriptionSource(vlessReality, 'inline');
    assert.ok(!maskedInline.includes('11111111'));
    assert.equal(inferNodeRegion('🇩🇪 Germany Fast'), 'DE');
});

test('mihomoConfig generates IN-USER mux listeners without skip-auth-prefixes, SSRF web guards, Iran direct rules, and injection-safe YAML', () => {
    const parsed = parseSubscriptionPayload([
        'vless://11111111-2222-3333-4444-555555555555@de1.example.net:443?security=tls&sni=de.example.net#NodeA',
        'trojan://secretpass@nl1.example.net:443?sni=nl.example.net#NodeB',
    ].join('\n'));
    assert.equal(parsed.nodes.length, 2);

    const yaml = generateMihomoConfig({
        controllerPort: 19090,
        controllerSecret: 'ctrl-secret-abc',
        muxPort: 17890,
        muxPassword: 'mux-pass-xyz',
        browserPort: 17891,
        terminalPort: 17892,
        nodes: parsed.nodes,
        iranDirectBypass: true,
        fragmentMode: 'balanced',
    });

    assert.ok(yaml.includes('geo-auto-update: false'));
    assert.ok(yaml.includes('find-process-mode: off'));
    assert.ok(yaml.includes('tcp-concurrent: true'));
    assert.ok(yaml.includes('unified-delay: true'));
    assert.ok(yaml.includes('ipv6: false'));
    assert.ok(yaml.includes('global-client-fingerprint: chrome'));
    assert.ok(yaml.includes('keep-alive-idle: 15'));
    assert.ok(yaml.includes('cache-algorithm: arc'));
    assert.ok(yaml.includes('lazy: false'));
    assert.ok(!yaml.includes('178.22.122.100'), 'Must not route DNS through slow/hijacking Shecan proxy DNS');
    assert.ok(!yaml.includes('185.51.200.2'), 'Must not route DNS through slow/hijacking Shecan proxy DNS');
    assert.ok(yaml.includes('proxy-server-nameserver:'));
    assert.ok(!yaml.includes('https://cloudflare-dns.com/dns-query'));
    assert.ok(!yaml.includes('https://dns.google/dns-query'));
    assert.ok(yaml.includes('name: "xratu-mux"'));
    assert.ok(yaml.includes('name: "xratu-browser"'));
    assert.ok(yaml.includes('name: "xratu-terminal"'));
    assert.ok(yaml.includes('IN-NAME,xratu-browser,XRATU-BROWSER'));
    assert.ok(yaml.includes('IN-NAME,xratu-terminal,XRATU-TERMINAL'));
    // Must NEVER emit skip-auth-prefixes (would break IN-USER loopback auth!)
    assert.ok(!yaml.includes('skip-auth-prefixes'));
    // SSRF guard rules for web user
    assert.ok(yaml.includes('AND,((IN-USER,web),(IP-CIDR,127.0.0.0/8,no-resolve)),REJECT'));
    assert.ok(yaml.includes('AND,((IN-USER,web),(IP-CIDR,169.254.0.0/16,no-resolve)),REJECT'));
    // Iran direct rules
    assert.ok(yaml.includes('DOMAIN-SUFFIX,ir,DIRECT'));
    assert.ok(yaml.includes('DOMAIN-SUFFIX,avalai.ir,DIRECT'));
    // Per-node IN-USER rules
    for (const node of parsed.nodes) {
        assert.ok(yaml.includes(`IN-USER,${muxUserForNode(node.id)},${node.id}`));
    }
    // Proxy URL formatting
    assert.equal(
        buildMuxProxyUrl(17890, 'u-default', 'mux-pass-xyz'),
        'http://u-default:mux-pass-xyz@127.0.0.1:17890',
    );
    // Bootstrap config
    const boot = generateBootstrapMihomoConfig(19090, 'sec');
    assert.ok(boot.includes('external-controller: "127.0.0.1:19090"'));
    assert.ok(boot.includes('MATCH,DIRECT'));

    // Physical uplink isolation config (VPN coexistence mode)
    const isolatedYaml = generateMihomoConfig({
        controllerPort: 19090,
        controllerSecret: 'ctrl-secret-abc',
        muxPort: 17890,
        muxPassword: 'mux-pass-xyz',
        browserPort: 17891,
        terminalPort: 17892,
        nodes: parsed.nodes,
        iranDirectBypass: true,
        fragmentMode: 'off',
        interfaceName: 'enp3s0',
        bypassSystemDns: true,
        extraNameservers: ['192.168.1.1', '198.18.0.2', '127.0.0.53'],
    });
    assert.ok(isolatedYaml.includes('interface-name: "enp3s0"'));
    assert.ok(isolatedYaml.includes('192.168.1.1'));
    assert.ok(!isolatedYaml.includes('198.18.0.2'), 'Fake-IP DNS must never be emitted');
    assert.ok(!isolatedYaml.includes('127.0.0.53'), 'Loopback DNS must never be emitted');
    assert.ok(!isolatedYaml.includes('- system'), 'system DNS must be omitted when bypassing VPN TUN');
});

test('uplinkInterface detects physical NICs and active VPN tunnels across Linux, macOS, and Windows', () => {
    // 1. Linux main table parsing (Clash Verge Meta + Ethernet + Wi-Fi metric ordering)
    const linuxRoutes = parseLinuxMainDefaultRoutes([
        'default via 192.168.1.1 dev wlp2s0 proto dhcp src 192.168.1.105 metric 600',
        'default via 192.168.1.1 dev enp3s0 proto dhcp src 192.168.1.103 metric 100',
        '198.18.0.0/30 dev Meta proto kernel scope link src 198.18.0.1',
    ].join('\n'));
    assert.deepEqual(linuxRoutes, ['enp3s0', 'wlp2s0']);

    const linuxPick = pickPhysicalUplinkFromInterfaces({
        lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
        Meta: [{ address: '198.18.0.1', netmask: '255.255.255.252', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '198.18.0.1/30' }],
        docker0: [{ address: '172.17.0.1', netmask: '255.255.0.0', family: 'IPv4', mac: '02:42:00:00:00:01', internal: false, cidr: '172.17.0.1/16' }],
        enp3s0: [{ address: '192.168.1.103', netmask: '255.255.255.0', family: 'IPv4', mac: 'aa:bb:cc:dd:ee:ff', internal: false, cidr: '192.168.1.103/24' }],
    }, linuxRoutes, ['192.168.1.11', '198.18.0.2', '127.0.0.53', '1.1.1.1']);
    assert.equal(linuxPick.hasVpnTunnel, true);
    assert.deepEqual(linuxPick.vpnTunnels, ['Meta']);
    assert.equal(linuxPick.interfaceName, 'enp3s0');
    assert.equal(linuxPick.ipv4, '192.168.1.103');
    assert.deepEqual(linuxPick.safeOsDnsServers, ['192.168.1.11', '1.1.1.1']);

    // 2. macOS netstat parsing + idle IPv6-only utun0 must NOT count as active VPN
    const darwinRoutes = parseDarwinDefaultRoutes([
        'Destination        Gateway            Flags               Netif Expire',
        'default            198.18.0.1         UGScg               utun3',
        'default            192.168.1.1        UGScIg                en0',
    ].join('\n'));
    assert.deepEqual(darwinRoutes, ['utun3', 'en0']);
    assert.equal(isLikelyVpnTunnelInterface('utun0', []), false);
    assert.equal(isLikelyVpnTunnelInterface('utun3', ['198.18.0.1']), true);

    const macNoVpn = pickPhysicalUplinkFromInterfaces({
        lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
        utun0: [{ address: 'fe80::1', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', mac: '00:00:00:00:00:00', internal: false, cidr: 'fe80::1/64', scopeid: 1 }],
        en0: [{ address: '192.168.0.15', netmask: '255.255.255.0', family: 'IPv4', mac: 'aa:bb:cc:dd:ee:01', internal: false, cidr: '192.168.0.15/24' }],
    }, ['en0']);
    assert.equal(macNoVpn.hasVpnTunnel, false);
    assert.equal(macNoVpn.interfaceName, 'en0');

    // 3. Windows PowerShell route parsing (Wintun/Clash + Wi-Fi)
    const winRoutes = parseWindowsDefaultRoutes('Clash\r\nWi-Fi\r\nEthernet\r\n');
    assert.deepEqual(winRoutes, ['Clash', 'Wi-Fi', 'Ethernet']);
    const winPick = pickPhysicalUplinkFromInterfaces({
        Clash: [{ address: '198.18.0.1', netmask: '255.255.255.252', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '198.18.0.1/30' }],
        'vEthernet (WSL)': [{ address: '172.25.0.1', netmask: '255.255.240.0', family: 'IPv4', mac: '00:15:5d:00:00:01', internal: false, cidr: '172.25.0.1/20' }],
        'Wi-Fi': [{ address: '192.168.1.44', netmask: '255.255.255.0', family: 'IPv4', mac: 'aa:bb:cc:dd:ee:02', internal: false, cidr: '192.168.1.44/24' }],
    }, winRoutes);
    assert.equal(winPick.hasVpnTunnel, true);
    assert.equal(winPick.interfaceName, 'Wi-Fi');

    // 4. Safe OS DNS filter strips loopback, link-local, Fake-IP, IPv6
    assert.deepEqual(
        filterSafeOsDnsServers(['127.0.0.1', '127.0.0.53', '198.18.0.2', '198.19.0.1', '169.254.1.1', '::1', '192.168.1.1', '8.8.8.8']),
        ['192.168.1.1', '8.8.8.8'],
    );
});

test('clientImporter discovers Clash Verge, FlClash, Hiddify, Nekoray & v2rayN profiles read-only and skips helper/traversal entries', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-client-import-'));
    try {
        const homeDir = path.join(tmp, 'home');
        const appData = path.join(homeDir, '.local', 'share');

        // 1. Clash Verge Rev (profiles.yaml with merge/script/remote/local + cached YAML)
        const cvDir = path.join(appData, 'io.github.clash-verge-rev.clash-verge-rev');
        await fs.mkdir(path.join(cvDir, 'profiles'), { recursive: true });
        await fs.writeFile(path.join(cvDir, 'profiles.yaml'), [
            'current: R123',
            'items:',
            '- uid: m1',
            '  type: merge',
            '  name: Merge',
            '  file: m1.yaml',
            '- uid: s1',
            '  type: script',
            '  name: Script',
            '  file: s1.js',
            '- uid: R123',
            '  type: remote',
            '  name: My Iran Sub',
            '  file: R123.yaml',
            '  url: https://panel.example.net/sub/super-secret-token-abc',
            '  extra:',
            '    upload: 100',
            '    download: 200',
            '    total: 1000',
            '    expire: 1900000000',
            '  updated: 1790000000',
            '- uid: Lbad',
            '  type: local',
            '  name: Traversal',
            '  file: ../../etc/passwd',
        ].join('\n'), 'utf8');
        await fs.writeFile(path.join(cvDir, 'profiles', 'R123.yaml'), [
            'proxies:',
            '  - name: "DE Frankfurt #1"',
            '    type: trojan',
            '    server: de-cv.example.net',
            '    port: 443',
            '    password: cv-secret-password',
        ].join('\n'), 'utf8');

        // 2. FlClash (config.json + cached profile yaml)
        const fcDir = path.join(appData, 'com.follow.clash');
        await fs.mkdir(path.join(fcDir, 'profiles'), { recursive: true });
        await fs.writeFile(path.join(fcDir, 'config.json'), JSON.stringify({
            profiles: [{
                id: 'fc-1',
                label: 'FlClash Sub',
                url: 'https://fl.example.net/api/secret-key-999',
                subscriptionInfo: { upload: 10, download: 20, total: 500, expire: 1900000000 },
            }],
        }), 'utf8');
        await fs.writeFile(path.join(fcDir, 'profiles', 'fc-1.yaml'), [
            'proxies:',
            '  - name: "NL FlClash"',
            '    type: ss',
            '    server: nl-fc.example.net',
            '    port: 8388',
            '    cipher: aes-256-gcm',
            '    password: fc-pass',
        ].join('\n'), 'utf8');

        // 3. Hiddify (Sing-Box JSON outbounds)
        const hidDir = path.join(appData, 'app.hiddify.com');
        await fs.mkdir(hidDir, { recursive: true });
        await fs.writeFile(path.join(hidDir, 'current-config.json'), JSON.stringify({
            outbounds: [
                { type: 'direct', tag: 'direct' },
                {
                    type: 'vless',
                    tag: 'FI Hiddify',
                    server: 'fi-hid.example.net',
                    server_port: 443,
                    uuid: '11111111-2222-3333-4444-555555555555',
                    tls: { enabled: true, server_name: 'fi-hid.example.net' },
                    transport: { type: 'ws', path: '/ws', headers: { Host: 'fi-hid.example.net' } },
                },
            ],
        }), 'utf8');

        // 4. Nekoray group JSON (URL needing fetch) & v2rayN guiNConfig.json
        const nekoGroups = path.join(appData, 'nekoray', 'config', 'groups');
        await fs.mkdir(nekoGroups, { recursive: true });
        await fs.writeFile(path.join(nekoGroups, '1.json'), JSON.stringify({
            name: 'Neko Group',
            url: 'https://neko.example.net/sub/token-777',
        }), 'utf8');

        const v2Dir = path.join(appData, 'v2rayN', 'guiConfigs');
        await fs.mkdir(v2Dir, { recursive: true });
        await fs.writeFile(path.join(v2Dir, 'guiNConfig.json'), JSON.stringify({
            subItem: [{ remarks: 'v2rayN Sub', url: 'https://v2n.example.net/sub/token-888' }],
        }), 'utf8');

        // Direct parser assertions
        const meta = parseClashProfilesIndexYaml(await fs.readFile(path.join(cvDir, 'profiles.yaml'), 'utf8'));
        assert.equal(meta.filter((m) => m.type === 'remote').length, 1);
        const quotedMeta = parseClashProfilesIndexYaml('items:\n- uid: q1\n  type: remote\n  name: \'"\\"QuotedSub\\""\'\n  url: https://q.example.net/sub/a\n');
        assert.equal(quotedMeta[0]?.name, 'QuotedSub');
        assert.equal(parseSingBoxOutboundsJson(await fs.readFile(path.join(hidDir, 'current-config.json'), 'utf8')).length, 1);

        // Full cross-client discovery
        const found = await discoverExternalClientSubscriptions({
            homeDir,
            appDataDir: appData,
            platform: 'linux',
        });
        assert.equal(found.length, 5);
        const byClient = new Map(found.map((f) => [f.client, f]));
        assert.equal(byClient.get('Clash Verge')?.nodes.length, 1);
        assert.equal(byClient.get('Clash Verge')?.sourceType, 'url');
        assert.equal(byClient.get('Clash Verge')?.totalBytes, 1000);
        assert.ok(!byClient.get('Clash Verge')?.maskedSource.includes('super-secret-token-abc'));
        assert.equal(byClient.get('FlClash')?.nodes.length, 1);
        assert.equal(byClient.get('Hiddify')?.nodes.length, 1);
        assert.equal(byClient.get('Hiddify')?.nodes[0].region, 'FI');
        assert.equal(byClient.get('Nekoray')?.needsFetch, true);
        assert.equal(byClient.get('v2rayN')?.needsFetch, true);
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('smartHunter classifies OpenCode vs Geo-Block separately, isolates same-host nodes, and aborts probes on first clean 200', async () => {
    // 1. OpenCode 429 FreeUsageLimitError + reset_time
    const resetIso = new Date(Date.now() + 30 * 60_000).toISOString();
    const ocErr = classifyOpenCodeRotatableError({
        endpoint: 'https://opencode.ai/zen/v1',
        status: 429,
        body: JSON.stringify({ error: { type: 'FreeUsageLimitError', message: 'Free limit reached', reset_time: resetIso } }),
    });
    assert.equal(ocErr.rotatable, true);
    assert.equal(ocErr.kind, 'rate_limited');
    assert.ok(typeof ocErr.cooldownUntil === 'number' && ocErr.cooldownUntil > Date.now());
    assert.equal(parseOpenCodeResetTimeMs('try again in 15 minutes', 1_000_000), 1_000_000 + 15 * 60_000);

    // 1b. OpenCode CLI JSON error event extracts nested error.name + error.data.statusCode/message/responseBody
    const cliErrEvents = parseCliEngineLine('opencode', JSON.stringify({
        type: 'error',
        error: { name: 'APIError', data: { statusCode: 429, message: 'Free usage limit exceeded' } },
    }));
    assert.equal(cliErrEvents.length, 1);
    assert.equal(cliErrEvents[0].type, 'error');
    const cliClassified = classifyOpenCodeRotatableError({
        endpoint: 'https://opencode.ai/zen/v1',
        isOpenCodeCli: true,
        body: cliErrEvents[0].message,
    });
    assert.equal(cliClassified.rotatable, true);
    assert.equal(cliClassified.kind, 'rate_limited');

    // 1c. OpenCode v2 retry event extracts error type + message for instant quota rotation
    const cliRetryEvents = parseCliEngineLine('opencode', JSON.stringify({
        type: 'retry',
        attempt: 2,
        error: { type: 'FreeUsageLimitError', message: 'Free usage limit reached' },
    }));
    assert.equal(cliRetryEvents.length, 1);
    assert.equal(cliRetryEvents[0].type, 'retry');
    assert.equal(cliRetryEvents[0].attempt, 2);
    assert.equal(
        classifyOpenCodeRotatableError({ endpoint: 'https://opencode.ai/zen/v1', isOpenCodeCli: true, body: cliRetryEvents[0].message }).kind,
        'rate_limited',
    );

    // 1d. HTTP 429 Retry-After header takes precedence over default 20m cooldown
    const retryAfter429 = classifyOpenCodeProbeResponse({
        endpoint: 'https://opencode.ai/zen/v1',
        status: 429,
        body: JSON.stringify({ type: 'error', error: { type: 'FreeUsageLimitError', message: 'Free usage limit reached' } }),
        retryAfterHeader: '3600',
        now: 1_000_000,
    });
    assert.equal(retryAfter429.ok, false);
    assert.equal(retryAfter429.kind, 'rate_limited');
    assert.equal(retryAfter429.cooldownUntil, 1_000_000 + 3_600_000);

    // 401 invalid paid API key must NOT rotate
    const paid401 = classifyOpenCodeRotatableError({
        endpoint: 'https://opencode.ai/zen/v1',
        status: 401,
        body: '{"error":"invalid_api_key"}',
    });
    assert.equal(paid401.rotatable, false);

    // 2. Separate Geo-Block classifier
    const geo403 = classifyGeoBlockRotatableError({
        endpoint: 'https://api.openai.com/v1',
        status: 403,
        body: '{"error":{"code":"unsupported_country_region_territory"}}',
    });
    assert.equal(geo403.rotatable, true);

    const geo451 = classifyGeoBlockRotatableError({
        endpoint: 'https://generativelanguage.googleapis.com/v1beta',
        status: 451,
        body: 'Unavailable for legal reasons',
    });
    assert.equal(geo451.rotatable, true);

    const normal400 = classifyGeoBlockRotatableError({
        endpoint: 'https://api.openai.com/v1',
        status: 400,
        body: '{"error":"bad_request"}',
    });
    assert.equal(normal400.rotatable, false);

    // 3. API-style aware OpenCode probe requests (strips opencode/ prefix & #effort, uses public free-tier auth)
    assert.equal(normalizeOpenCodeModelSlug('opencode/minimax-m2.5-free#high'), 'minimax-m2.5-free');
    assert.equal(normalizeOpenCodeModelSlug('opencode/gpt-5-nano'), 'gpt-5-nano');
    assert.equal(normalizeOpenCodeModelSlug('default'), 'big-pickle');

    const minimaxProbe = buildOpenCodeProbeRequest({ endpoint: 'https://opencode.ai/zen/v1', model: 'opencode/minimax-m2.5-free' });
    assert.ok(minimaxProbe.url.endsWith('/messages'));
    assert.equal(minimaxProbe.model, 'minimax-m2.5-free');
    assert.equal(JSON.parse(minimaxProbe.init.body).model, 'minimax-m2.5-free');
    assert.equal(JSON.parse(minimaxProbe.init.body).max_tokens, 1);
    assert.equal(minimaxProbe.init.headers.get('x-api-key'), 'public');

    const nanoProbe = buildOpenCodeProbeRequest({ endpoint: 'https://opencode.ai/zen/v1', model: 'opencode/gpt-5-nano' });
    assert.ok(nanoProbe.url.endsWith('/responses'));
    assert.equal(JSON.parse(nanoProbe.init.body).model, 'gpt-5-nano');
    assert.equal(JSON.parse(nanoProbe.init.body).max_output_tokens, 16);
    assert.equal(nanoProbe.init.headers.get('Authorization'), 'Bearer public');

    const pickleProbe = buildOpenCodeProbeRequest({ endpoint: 'https://opencode.ai/zen/v1', model: 'opencode/big-pickle' });
    assert.ok(pickleProbe.url.endsWith('/chat/completions'));
    assert.equal(JSON.parse(pickleProbe.init.body).model, 'big-pickle');
    assert.equal(pickleProbe.init.headers.get('Authorization'), 'Bearer public');

    // 3b. Probe response classifier catches HTTP 429, HTTP-200-wrapped FreeUsageLimitError, Cloudflare HTML, and Retry-After
    const okVerdict = classifyOpenCodeProbeResponse({
        endpoint: 'https://opencode.ai/zen/v1',
        status: 200,
        body: JSON.stringify({ id: 'msg_1', content: [{ type: 'text', text: 'ok' }] }),
    });
    assert.equal(okVerdict.ok, true);

    const wrapped200Limit = classifyOpenCodeProbeResponse({
        endpoint: 'https://opencode.ai/zen/v1',
        status: 200,
        body: JSON.stringify({ error: { type: 'FreeUsageLimitError', message: 'Free usage quota exceeded' } }),
        retryAfterHeader: '300',
        now: 1_000_000,
    });
    assert.equal(wrapped200Limit.ok, false);
    assert.equal(wrapped200Limit.kind, 'rate_limited');
    assert.equal(wrapped200Limit.cooldownUntil, 1_300_000);

    const cf200Html = classifyOpenCodeProbeResponse({
        endpoint: 'https://opencode.ai/zen/v1',
        status: 200,
        body: '<!DOCTYPE html><html><title>Just a moment...</title></html>',
    });
    assert.equal(cf200Html.ok, false);
    assert.equal(cf200Html.kind, 'geo_blocked');

    // 4. Independent node reputation + per-model isolation + worker cancellation on first winner
    const store = new ProxyReputationStore();
    const candidates = [
        { id: 'n1', name: 'DE-1', server: '1.1.1.1', enabled: true },
        { id: 'n2', name: 'DE-1-clone', server: '1.1.1.1', enabled: true }, // Shared ingress, separate route.
        { id: 'n3', name: 'NL-1', server: '2.2.2.2', enabled: true },
        { id: 'n4', name: 'FI-1', server: '3.3.3.3', enabled: true },
    ];
    store.markOpenCodeFailed('n1', '1.1.1.1', 'rate_limited', Date.now() + 60_000, undefined, 'opencode/minimax-m2.5-free');
    assert.equal(store.get('n2', '1.1.1.1').opencodeStatus, 'unknown');
    assert.equal(store.getOpenCodeModelStatus('n2', 'minimax-m2.5-free').status, 'unknown');
    // Different free model on the same node stays unknown (not falsely marked limited or clean!)
    assert.equal(store.getOpenCodeModelStatus('n1', 'big-pickle').status, 'unknown');

    const probedIds = [];
    const abortedIds = [];
    const outcome = await runSmartNodeHunt({
        mode: 'opencode',
        reason: 'opencode_limit',
        targetLabel: 'minimax-m2.5-free',
        model: 'opencode/minimax-m2.5-free',
        nodes: candidates,
        reputation: store,
        failedNodeId: 'n1',
        concurrency: 2,
        probeNode: async (node, signal) => {
            probedIds.push(node.id);
            if (node.id === 'n3') {
                return { ok: true, latencyMs: 42 };
            }
            return await new Promise((resolve) => {
                const timer = setTimeout(() => resolve({ ok: true, latencyMs: 500 }), 400);
                signal.addEventListener('abort', () => {
                    clearTimeout(timer);
                    abortedIds.push(node.id);
                    resolve({ ok: false, kind: 'dead' });
                });
            });
        },
    });
    assert.equal(outcome.found, true);
    assert.equal(outcome.nodeId, 'n3');
    assert.equal(store.getOpenCodeModelStatus('n3', 'minimax-m2.5-free').status, 'clean');
    assert.equal(store.getOpenCodeModelStatus('n3', 'big-pickle').status, 'unknown');
    assert.ok(!probedIds.includes('n1'));
    assert.ok(probedIds.includes('n2'), 'a shared host does not imply a shared exit');
    assert.ok(abortedIds.includes('n2'), 'slower in-flight probe should be aborted immediately after winner');

    // 5. Shared CDN / CloudFront nodes are NEVER collapsed or sibling-poisoned together
    const cdnStore = new ProxyReputationStore();
    const cdnNodes = [
        { id: 'c1', name: 'UK Edge', server: 'd350ccc78zsbd7.cloudfront.net', region: 'GB', enabled: true },
        { id: 'c2', name: 'DE Edge', server: 'd350ccc78zsbd7.cloudfront.net', region: 'DE', enabled: true },
        { id: 'c3', name: 'NL Edge', server: 'd350ccc78zsbd7.cloudfront.net', region: 'NL', enabled: true },
    ];
    cdnStore.markOpenCodeFailed('c1', 'd350ccc78zsbd7.cloudfront.net', 'rate_limited', Date.now() + 60_000, undefined, 'deepseek-v4.1-flash-free');
    assert.equal(cdnStore.getOpenCodeModelStatus('c1', 'deepseek-v4.1-flash-free').status, 'rate_limited');
    assert.equal(cdnStore.getOpenCodeModelStatus('c2', 'deepseek-v4.1-flash-free').status, 'unknown', 'distinct CloudFront node must not be sibling-poisoned');
    assert.equal(cdnStore.getOpenCodeModelStatus('c3', 'deepseek-v4.1-flash-free').status, 'unknown');
    const cdnEligible = cdnStore.selectUniqueCandidates(cdnNodes, { mode: 'opencode', model: 'deepseek-v4.1-flash-free' });
    assert.deepEqual(cdnEligible.map((n) => n.id), ['c2', 'c3']);
});

test('builtin xratu-proxy skill is discovered, readable, read-only, and shadowable by user skill', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-builtin-skill-'));
    try {
        const ws = path.join(tmp, 'workspace');
        const home = path.join(tmp, 'home');
        await fs.mkdir(ws, { recursive: true });
        await fs.mkdir(home, { recursive: true });

        const skills = discoverSkills({ workspaceRoot: ws, homedir: home });
        const proxySkill = skills.find((s) => s.name === 'xratu-proxy');
        assert.ok(proxySkill, 'xratu-proxy built-in skill must be discovered');
        assert.equal(proxySkill.source, 'builtin');
        assert.equal(proxySkill.dirPath, `${BUILTIN_SKILL_PREFIX}xratu-proxy`);
        assert.equal(proxySkill.shadowed, undefined);

        const body = readSkillBody(proxySkill.dirPath);
        assert.ok(body && body.includes('proxy_find_working_node'));
        const raw = readSkillRaw(proxySkill.dirPath);
        assert.ok(raw && raw.startsWith('---'));

        // Read-only protection
        assert.equal(await isKnownSkillsPath(proxySkill.dirPath, { workspaceRoot: ws, homedir: home }), false);
        assert.equal(await saveSkillContent(proxySkill.dirPath, 'hack', { workspaceRoot: ws, homedir: home }), false);
        assert.equal(await deleteSkillDir(proxySkill.dirPath, { workspaceRoot: ws, homedir: home }), false);

        // User skill with same name shadows built-in
        const userSkillDir = path.join(ws, '.xratu', 'skills', 'xratu-proxy');
        await fs.mkdir(userSkillDir, { recursive: true });
        await fs.writeFile(
            path.join(userSkillDir, 'SKILL.md'),
            '---\nname: xratu-proxy\ndescription: Custom override\n---\n# Custom\n',
            'utf8',
        );
        const shadowedList = discoverSkills({ workspaceRoot: ws, homedir: home });
        const userEntry = shadowedList.find((s) => s.name === 'xratu-proxy' && s.source === 'project-xratu');
        const builtinEntry = shadowedList.find((s) => s.name === 'xratu-proxy' && s.source === 'builtin');
        assert.ok(userEntry && !userEntry.shadowed);
        assert.ok(builtinEntry && builtinEntry.shadowed === true);
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('desktopWeb assertPublicWebUrl skips local DNS poisoning when proxied while still blocking private literals & local hosts', async () => {
    // Public domain with no local DNS record passes when proxied (Mihomo web IN-USER guards private CIDRs)
    const u = await assertPublicWebUrl('https://nonexistent.invalid-domain.example/docs', { proxied: true });
    assert.equal(u.hostname, 'nonexistent.invalid-domain.example');

    // Literal loopback/private/link-local IPs & .local/.internal are STILL blocked even when proxied
    await assert.rejects(() => assertPublicWebUrl('http://127.0.0.1/secret', { proxied: true }), /non-public|private|local/i);
    await assert.rejects(() => assertPublicWebUrl('http://169.254.169.254/latest/meta-data', { proxied: true }), /non-public|private|local/i);
    await assert.rejects(() => assertPublicWebUrl('http://10.0.0.1/admin', { proxied: true }), /non-public|private|local/i);
    await assert.rejects(() => assertPublicWebUrl('http://router.local/', { proxied: true }), /non-public|local|private/i);
    await assert.rejects(() => assertPublicWebUrl('http://localhost:8080/', { proxied: true }), /non-public|local|private/i);
});

test('OpenCode hunts use the full enabled pool even with one ingress and failed generic pings', async () => {
    const reputation = new ProxyReputationStore();
    const nodes = Array.from({ length: 49 }, (_, i) => ({
        id: 'exit-' + i, name: String(i), server: 'relay.example.net', enabled: i !== 4,
    }));
    const probed = new Set();
    const outcome = await runSmartNodeHunt({
        mode: 'opencode', reason: 'manual', targetLabel: 'big-pickle', model: 'big-pickle',
        nodes, reputation, precheckDelay: async () => null,
        probeNode: async node => {
            probed.add(node.id);
            return node.id === 'exit-48' ? { ok: true, latencyMs: 42 } : { ok: false, kind: 'rate_limited' };
        },
    });
    assert.equal(outcome.nodeId, 'exit-48');
    assert.equal(probed.size, 48);
    assert.ok(!probed.has('exit-4'));
    reputation.recordLatency('exit-48', 'relay.example.net', null);
    assert.equal(reputation.getOpenCodeModelStatus('exit-48', 'big-pickle').status, 'clean');
    assert.equal(reputation.getOpenCodeModelStatus('exit-48', 'big-pickle', Date.now() + 360000).status, 'unknown');
    for (const body of ['', '{}', 'ok', '{"choices":[]}']) {
        assert.equal(classifyOpenCodeProbeResponse({ endpoint: 'https://opencode.ai/zen/v1', status: 200, body }).ok, false);
    }
});

test('v2rayN Windows SQLite subscriptions and local profiles, portable folder and legacy JSON use the same guarded importer', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-v2ray-client-'));
    const root = path.join(home, 'Local', 'v2rayN');
    const dir = path.join(root, 'guiConfigs');
    try {
        await fs.mkdir(dir, { recursive: true });
        const file = path.join(dir, 'guiNDB.db');
        const db = new DatabaseSync(file);
        db.exec(`
            CREATE TABLE SubItem(Id TEXT, Remarks TEXT, Url TEXT);
            INSERT INTO SubItem VALUES ('s1', 'Work', 'https://profiles.example.net/sub/secret-path');
            CREATE TABLE ProfileItem(ConfigType INTEGER, Remarks TEXT, Address TEXT, Port INTEGER, Password TEXT,
                Subid TEXT, Network TEXT, StreamSecurity TEXT, Sni TEXT, RequestHost TEXT, Path TEXT, ProtoExtra TEXT);
            INSERT INTO ProfileItem VALUES (5,'NL','relay.example.net',443,'11111111-2222-3333-4444-555555555555',
                's1','ws','tls','example.net','ws.example.net','/edge','{}'),
                (3,'SS','ss.example.net',8388,'topsecret','','','','','','','{"ssMethod":"aes-256-gcm"}'),
                (6,'blocked','127.0.0.1',443,'topsecret','','','','','','','{}');
        `);
        db.close();
        const original = await fs.readFile(file);
        await fs.writeFile(path.join(dir, 'guiNConfig.json'), '\uFEFF' + JSON.stringify({
            SubItem: [{ Id: 's1', Remarks: 'Older', Url: 'https://profiles.example.net/sub/secret-path' }],
            vmess: [{ configType: 6, remarks: 'Legacy', id: 'password', address: 'legacy.example.net', port: 443 }],
        }));
        for (const opts of [{ platform: 'win32', homeDir: home, appDataDir: home, localAppDataDir: path.join(home, 'Local') },
            { clientFolder: root }, { clientFolder: dir }]) {
            const profiles = await discoverExternalClientSubscriptions(opts);
            assert.equal(profiles.length, 3);
            const work = profiles.find(p => p.name === 'Work');
            assert.equal(work.needsFetch, false);
            assert.equal(work.nodes[0].mihomo['ws-opts'].headers.Host, 'ws.example.net');
            assert.equal(work.nodes[0].mihomo.servername, 'example.net');
            assert.ok(!work.maskedSource.includes('secret-path'));
            assert.deepEqual(profiles.flatMap(p => p.nodes.map(n => n.protocol)).sort(), ['ss', 'trojan', 'vless']);
        }
        assert.deepEqual(await fs.readFile(file), original);
        assert.deepEqual((await fs.readdir(dir)).sort(), ['guiNConfig.json', 'guiNDB.db']);
    } finally {
        await fs.rm(home, { recursive: true, force: true });
    }
});

test('desktop client discovery handles Party, Nyanpasu, CFW, standalone YAML and Neko group directories', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-client-layouts-'));
    const root = path.join(home, 'Roaming');
    const write = async (file, contents) => {
        await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await fs.writeFile(path.join(root, file), contents);
    };
    const yaml = name => 'proxies:\n  - {name: ' + name + ', type: trojan, server: ' + name + '.example.net, port: 443, password: fixture}\n';
    try {
        await write('mihomo-party/profiles/profile.yaml', 'items:\n  - id: 123\n    name: Party\n    type: local');
        await write('mihomo-party/profiles/123.yaml', yaml('party'));
        await write('clash-nyanpasu/profiles.yaml', 'items:\n- uid: first\n  name: Nyanpasu\n  type: local');
        await write('clash-nyanpasu/profiles/first.yaml', yaml('nyanpasu'));
        await write('clash/profiles/list.yml', 'files:\n  - file: 2.yml\n    name: CFW');
        await write('clash/profiles/2.yml', yaml('cfw'));
        await write('mihomo/config.yaml', yaml('mihomo'));
        await write('clash/config.yaml', yaml('clash'));
        for (const name of ['nekobox', 'throne']) {
            await write(name + '/groups/1.json', JSON.stringify({ name, url: 'https://' + name + '.example.net/secret' }));
        }
        const found = await discoverExternalClientSubscriptions({ platform: 'win32', homeDir: home,
            appDataDir: root, localAppDataDir: root });
        assert.deepEqual(found.map(p => p.client).sort(), [
            'Clash CLI', 'Clash Nyanpasu', 'Clash for Windows', 'Mihomo CLI', 'Mihomo Party', 'Nekobox', 'Throne',
        ]);
        assert.equal(found.filter(p => p.needsFetch).length, 2);
        assert.equal(found.flatMap(p => p.nodes).length, 5);
    } finally {
        await fs.rm(home, { recursive: true, force: true });
    }
});


test('a successful native probe cannot erase a model failure that arrived during the probe', () => {
    const store = new ProxyReputationStore();
    const now = Date.now();
    store.markOpenCodeFailed('exit-race', 'relay.example.com', 'rate_limited', now + 60000, now + 2, 'big-pickle');
    assert.equal(store.markOpenCodeClean('exit-race', 'relay.example.com', 10, now + 3, 'big-pickle', now), false);
    assert.equal(store.getOpenCodeModelStatus('exit-race', 'big-pickle', now + 4).status, 'rate_limited');
    assert.equal(store.markOpenCodeClean('exit-race', 'relay.example.com', 10, now + 5, 'big-pickle', now + 4), true);
    assert.equal(store.getOpenCodeModelStatus('exit-race', 'big-pickle', now + 6).status, 'clean');
});

test('oversize v2rayN WAL cannot silently import stale main database rows', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const { readV2rayDatabase } = await import('../out/network/v2rayN.js');
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'xratu-wal-'));
    try {
        const file = path.join(home, 'guiNDB.db');
        const db = new DatabaseSync(file);
        db.exec("CREATE TABLE SubItem (id TEXT, remarks TEXT, url TEXT); INSERT INTO SubItem VALUES ('s','Stale','https://example.net/sub')");
        db.close();
        assert.equal((await readV2rayDatabase(file)).length, 1);
        const wal = await fs.open(file + '-wal', 'w');
        await wal.truncate(64 * 1024 * 1024 + 1);
        await wal.close();
        assert.deepEqual(await readV2rayDatabase(file), []);
    } finally { await fs.rm(home, { recursive:true, force:true }); }
});

test('v2rayN HTTP preserves TLS and explicit port 80 through import', async () => {
    const { v2rayProfiles } = await import('../out/network/v2rayN.js');
    const [group] = v2rayProfiles([], [
        { configType: 10, address: 'plain.example.net', port: 80 },
        { configType: 10, address: 'tls.example.net', port: 8443, streamSecurity: 'tls' },
    ]);
    const { nodes } = parseSubscriptionPayload([...group.links,
        'ss://' + Buffer.from('aes-256-gcm:secret').toString('base64') + '@relay.example.net:80#relay',
    ].join('\n'));
    assert.deepEqual(nodes.map(node => node.port), [80, 8443, 80]);
    assert.equal(nodes[1].mihomo.tls, true);
});

test('Shadowsocks normalizes abbreviated loopback hosts in both URI formats', () => {
    const credentials = 'aes-256-gcm:secret';
    const authority = credentials + '@127.1:8388';
    for (const uri of ['ss://' + authority, 'ss://' + Buffer.from(authority).toString('base64')]) {
        assert.equal(parseSubscriptionPayload(uri).nodes.length, 0);
    }
});
