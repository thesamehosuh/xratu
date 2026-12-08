import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAnsiSegments, stripAnsi } from '../src/ansi';

test('parseAnsiSegments decodes standard, bright, 256-color and truecolor SGR spans safely', () => {
    const raw = '\x1b[1;32mPASS\x1b[0m \x1b[38;5;208mwarn\x1b[0m \x1b[38;2;20;227;200mteal\x1b[0m';
    const segs = parseAnsiSegments(raw);
    assert.equal(segs.length, 5);
    assert.deepEqual(segs[0], { text: 'PASS', fg: '#3fb950', bold: true });
    assert.deepEqual(segs[1], { text: ' ' });
    assert.equal(segs[2].text, 'warn');
    assert.ok(segs[2].fg?.startsWith('rgb('));
    assert.deepEqual(segs[4], { text: 'teal', fg: 'rgb(20, 227, 200)' });
});

test('parseAnsiSegments maps white and bright foregrounds to readable dark inks in light scheme', () => {
    const raw = '\x1b[32mPASS\x1b[0m \x1b[37mwhite\x1b[0m \x1b[97mbright\x1b[0m';
    const segs = parseAnsiSegments(raw, 'light');
    assert.deepEqual(segs[0], { text: 'PASS', fg: '#116329' });
    assert.deepEqual(segs[2], { text: 'white', fg: '#57606a' });
    assert.deepEqual(segs[4], { text: 'bright', fg: '#18181b' });
});

for (const scheme of ['light', 'dark'] as const) {
    test(`parseAnsiSegments uses the standard foreground and background palettes for indexed colors in ${scheme} mode`, () => {
        for (let index = 0; index < 16; index++) {
            const fg = index < 8 ? 30 + index : 90 + index - 8;
            const bg = fg + 10;
            assert.deepEqual(
                parseAnsiSegments(`\x1b[38;5;${index};48;5;${index}mtext`, scheme),
                parseAnsiSegments(`\x1b[${fg};${bg}mtext`, scheme),
            );
        }
        const [brightOnBright] = parseAnsiSegments('\x1b[97;48;5;15mtext', scheme);
        assert.deepEqual([brightOnBright], parseAnsiSegments('\x1b[97;107mtext', scheme));
        assert.notEqual(brightOnBright.fg, brightOnBright.bg);
    });
}

test('stripAnsi strips OSC window titles and simulates carriage return overwrite', () => {
    const raw = '\x1b]0;shell title\x07loading...\rdone!\r\n';
    assert.equal(stripAnsi(raw), 'done!\n');
});
