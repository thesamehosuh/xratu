/**
 * Pure, dependency-free ANSI SGR escape-sequence tokenizer for the desktop terminal drawer.
 * Safely turns terminal output chunks into styled text spans without dangerouslySetInnerHTML.
 */

export interface AnsiSegment {
    text: string;
    fg?: string;
    bg?: string;
    bold?: boolean;
    dim?: boolean;
    italic?: boolean;
    underline?: boolean;
}

const ANSI_COLORS: Record<number, string> = {
    30: '#484f58',
    31: '#f85149',
    32: '#3fb950',
    33: '#d29922',
    34: '#58a6ff',
    35: '#bc8cff',
    36: '#39c5cf',
    37: '#e6edf3',
    90: '#6e7681',
    91: '#ff7b72',
    92: '#56d364',
    93: '#e3b341',
    94: '#79c0ff',
    95: '#d2a8ff',
    96: '#56d4dd',
    97: '#ffffff',
};

const ANSI_BG_COLORS: Record<number, string> = {
    40: '#21262d',
    41: '#6e1c1a',
    42: '#1b4721',
    43: '#5a3d0c',
    44: '#153b66',
    45: '#442663',
    46: '#14444a',
    47: '#c9d1d9',
    100: '#30363d',
    101: '#8b2421',
    102: '#235c2a',
    103: '#734f11',
    104: '#1d4d82',
    105: '#593380',
    106: '#1c5a61',
    107: '#f0f6fc',
};

const ANSI_LIGHT_COLORS: Record<number, string> = {
    30: '#24292f',
    31: '#cf222e',
    32: '#116329',
    33: '#9a6700',
    34: '#0969da',
    35: '#8250df',
    36: '#0e7490',
    37: '#57606a',
    90: '#6e7781',
    91: '#a40e26',
    92: '#1a7f37',
    93: '#7d4e00',
    94: '#218bff',
    95: '#6639ba',
    96: '#0891b2',
    97: '#18181b',
};

const ANSI_LIGHT_BG_COLORS: Record<number, string> = {
    40: '#e2e8f0',
    41: '#ffebe9',
    42: '#dafbe1',
    43: '#fff8c5',
    44: '#ddf4ff',
    45: '#fbefff',
    46: '#dff6fa',
    47: '#f1f5f9',
    100: '#cbd5e1',
    101: '#ffd7d5',
    102: '#aceebb',
    103: '#fae17d',
    104: '#b6e3ff',
    105: '#ecd6ff',
    106: '#bae6fd',
    107: '#ffffff',
};

function xterm256Color(n: number, palette: Record<number, string>, isBackground: boolean): string | undefined {
    if (n < 0 || n > 255) return undefined;
    const backgroundOffset = isBackground ? 10 : 0;
    if (n < 8) return palette[30 + n + backgroundOffset];
    if (n < 16) return palette[90 + (n - 8) + backgroundOffset];
    if (n < 232) {
        const idx = n - 16;
        const r = Math.floor(idx / 36);
        const g = Math.floor((idx % 36) / 6);
        const b = idx % 6;
        const scale = (v: number) => (v === 0 ? 0 : 55 + v * 40);
        return `rgb(${scale(r)}, ${scale(g)}, ${scale(b)})`;
    }
    const gray = 8 + (n - 232) * 10;
    return `rgb(${gray}, ${gray}, ${gray})`;
}

// Strip OSC (`\x1b]...BEL|ST`), DCS (`\x1bP...ST`), charset selectors, and non-SGR CSI.
const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const DCS_RE = /\x1bP[^\x1b]*\x1b\\/g;
const OTHER_ESC_RE = /\x1b(?:\[[0-9;?<>=]*[A-LN-Za-ln-z]|[()][AB012]|[=>])/g;
const SGR_RE = /\x1b\[([0-9;]*)m/g;

/** Normalize raw terminal stream text: resolve `\r\n`, simulate single-line `\r` overwrite, strip OSC/DCS. */
export function normalizeTerminalText(raw: string): string {
    const cleaned = raw
        .replace(OSC_RE, '')
        .replace(DCS_RE, '')
        .replace(OTHER_ESC_RE, '')
        .replace(/\x07/g, '')
        .replace(/\r\n/g, '\n');

    const lines = cleaned.split('\n');
    const resolved = lines.map((line) => {
        if (!line.includes('\r')) return line;
        const parts = line.split('\r');
        // Keep the last non-empty carriage-return overwrite on the line.
        for (let i = parts.length - 1; i >= 0; i--) {
            if (parts[i].length > 0) return parts[i];
        }
        return '';
    });
    return resolved.join('\n');
}

export function parseAnsiSegments(raw: string, scheme: 'dark' | 'light' = 'dark'): AnsiSegment[] {
    const fgPalette = scheme === 'light' ? ANSI_LIGHT_COLORS : ANSI_COLORS;
    const bgPalette = scheme === 'light' ? ANSI_LIGHT_BG_COLORS : ANSI_BG_COLORS;
    const text = normalizeTerminalText(raw);
    const segments: AnsiSegment[] = [];
    let fg: string | undefined;
    let bg: string | undefined;
    let bold = false;
    let dim = false;
    let italic = false;
    let underline = false;

    const pushText = (chunk: string) => {
        if (!chunk) return;
        segments.push({
            text: chunk,
            ...(fg ? { fg } : {}),
            ...(bg ? { bg } : {}),
            ...(bold ? { bold: true } : {}),
            ...(dim ? { dim: true } : {}),
            ...(italic ? { italic: true } : {}),
            ...(underline ? { underline: true } : {}),
        });
    };

    let lastIndex = 0;
    SGR_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = SGR_RE.exec(text)) !== null) {
        if (match.index > lastIndex) {
            pushText(text.slice(lastIndex, match.index));
        }
        lastIndex = SGR_RE.lastIndex;
        const codes = match[1]
            ? match[1].split(';').map((c) => (c === '' ? 0 : Number.parseInt(c, 10)))
            : [0];
        for (let i = 0; i < codes.length; i++) {
            const code = codes[i];
            if (code === 0) {
                fg = undefined;
                bg = undefined;
                bold = false;
                dim = false;
                italic = false;
                underline = false;
            } else if (code === 1) {
                bold = true;
            } else if (code === 2) {
                dim = true;
            } else if (code === 3) {
                italic = true;
            } else if (code === 4) {
                underline = true;
            } else if (code === 22) {
                bold = false;
                dim = false;
            } else if (code === 23) {
                italic = false;
            } else if (code === 24) {
                underline = false;
            } else if (code === 39) {
                fg = undefined;
            } else if (code === 49) {
                bg = undefined;
            } else if (fgPalette[code]) {
                fg = fgPalette[code];
            } else if (bgPalette[code]) {
                bg = bgPalette[code];
            } else if (code === 38 || code === 48) {
                const isBg = code === 48;
                const mode = codes[i + 1];
                if (mode === 5 && codes[i + 2] !== undefined) {
                    const resolved = xterm256Color(codes[i + 2], isBg ? bgPalette : fgPalette, isBg);
                    if (isBg) bg = resolved;
                    else fg = resolved;
                    i += 2;
                } else if (mode === 2 && codes[i + 4] !== undefined) {
                    const rgb = `rgb(${codes[i + 2]}, ${codes[i + 3]}, ${codes[i + 4]})`;
                    if (isBg) bg = rgb;
                    else fg = rgb;
                    i += 4;
                }
            }
        }
    }
    if (lastIndex < text.length) {
        pushText(text.slice(lastIndex));
    }
    return segments;
}

export function stripAnsi(raw: string): string {
    return normalizeTerminalText(raw).replace(SGR_RE, '');
}
