// Official OpenCode CLI npm release assets; pinned SHA-512 integrity is verified before extraction.
// Ported from ~/Projects/xratu/src/engines/opencode/releases.ts (MIT/Apache notices in THIRD_PARTY_NOTICES.txt).

export const OPENCODE_VERSION = '2.0.30';

export interface OpenCodeReleaseAsset {
    readonly tarball: string;
    readonly integrity: string;
}

export const OPENCODE_RELEASES: Readonly<Record<string, OpenCodeReleaseAsset>> = {
    'linux-x64-baseline': {
        tarball: 'https://registry.npmjs.org/@opencode/cli-linux-x64-baseline/-/cli-linux-x64-baseline-2.0.30.tgz',
        integrity: 'sha512-TLogU0tVEAyoRlXuqQSuvoeB6dVMy7u0SbM2GV8B0jfu4ErQubTxuZjn5zViX3VUWMoRwt7XzsifO0sysSnBxA==',
    },
    'linux-x64-baseline-musl': {
        tarball: 'https://registry.npmjs.org/@opencode/cli-linux-x64-baseline-musl/-/cli-linux-x64-baseline-musl-2.0.30.tgz',
        integrity: 'sha512-fDx5pxLCDFWhnplOWIbfQxwncR0ppNj6KBmdpqhoq6diZyTw9QmQ6Imv0yIxaBFneetcYpFkNvkioUxH9AhM2w==',
    },
    'linux-arm64': {
        tarball: 'https://registry.npmjs.org/@opencode/cli-linux-arm64/-/cli-linux-arm64-2.0.30.tgz',
        integrity: 'sha512-EQzVA40jWkbYMQGdqC3y7I7DOUnw5zYhPPwCa2vFb/MK/BuBkHZqPcsDABD82ECaNVGJo43kz8s0Ckodb8EA4w==',
    },
    'linux-arm64-musl': {
        tarball: 'https://registry.npmjs.org/@opencode/cli-linux-arm64-musl/-/cli-linux-arm64-musl-2.0.30.tgz',
        integrity: 'sha512-41c6SCnZ+v3awztsGolbnS1kSF3vUVdhD0X/Mlc/dCGv98AYE2BGN+N5no0EWfErAV47017ykSorkHSLj97ZIw==',
    },
    'darwin-x64-baseline': {
        tarball: 'https://registry.npmjs.org/@opencode/cli-darwin-x64-baseline/-/cli-darwin-x64-baseline-2.0.30.tgz',
        integrity: 'sha512-NRmBo8sPpJ0dcKHr7Wo+y7cD/aejGaIhk854CoknSMxOkMKM7QGW1s2j+TrwKumUNSuAembz9rtjSRkHY/VYbA==',
    },
    'darwin-arm64': {
        tarball: 'https://registry.npmjs.org/@opencode/cli-darwin-arm64/-/cli-darwin-arm64-2.0.30.tgz',
        integrity: 'sha512-pXiRPtYr8BERCcx4/dUzCUra3vxsQffTa/8l6rjODNBgWAoxLlWJaXxrGmQ907uRPaUY0OT7HQvTmUzRTnkj9g==',
    },
    'windows-x64-baseline': {
        tarball: 'https://registry.npmjs.org/@opencode/cli-windows-x64-baseline/-/cli-windows-x64-baseline-2.0.30.tgz',
        integrity: 'sha512-JMmSTcFdClJvSLB/IlSPG4hn0sB92LGw3VjuH/iVhRBO4D9+su87f51dbndE3yBF1QH5HMVwFe80hP3Q/0M/fQ==',
    },
    'windows-arm64': {
        tarball: 'https://registry.npmjs.org/@opencode/cli-windows-arm64/-/cli-windows-arm64-2.0.30.tgz',
        integrity: 'sha512-yq/yu/g9WDTtPEDzrx5TWCUT/nLmek98sYp0MGN4zHyJ8KE90JEy0Fpae9JywQPW1SyjO8QpAV+Y8yxrQaZ/Ug==',
    },
};

export function resolveOpenCodeReleaseTarget(
    platform: NodeJS.Platform = process.platform,
    arch: string = process.arch,
    musl = false,
): string {
    const osName = platform === 'win32' ? 'windows' : platform;
    const target = `${osName}-${arch}${arch === 'x64' ? '-baseline' : ''}${osName === 'linux' && musl ? '-musl' : ''}`;
    if (!OPENCODE_RELEASES[target]) {
        throw new Error(`OpenCode CLI has no supported managed release for ${platform}/${arch}`);
    }
    return target;
}
