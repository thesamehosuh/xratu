import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const sourceRoots = ['desktop', 'packages/engine/src', 'packages/engine/bundled-skills', 'webview-ui', 'scripts'];
const sourceFile = /\.(?:[cm]?js|tsx?|css|html|md|json)$/u;
const disallowedDashes = /[\u2013\u2014]/u;
const disallowedPersian = /[\u200c\u0621\u0623-\u0625\u0640\u0643\u064a-\u065f\u0670]|\u0645\u06cc\u0622/u;
const formalPersian = /(?<!\p{L})(?:را|همان|آن|شما|است|اگر|اکنون|سپس|میشود|میکند|میدهد|میتواند|نمیشود|کنید)(?!\p{L})/u;
const violations = [];

function scan(directory) {
    for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
        const file = join(directory, entry.name);
        if (entry.isDirectory()) {
            if (!['node_modules', 'out', 'dist'].includes(entry.name)) scan(file);
        } else if (entry.isFile() && sourceFile.test(file)) {
            const lines = readFileSync(join(root, file), 'utf8').split(/\r?\n/u);
            const pathParts = file.split(/[\\/]/u);
            // Skill guides and test fixtures quote the spellings they check.
            const enforceOrthography = !pathParts.includes('bundled-skills') && !pathParts.includes('test');
            const isCatalog = ['strings.ts', 'i18n.ts'].includes(entry.name);
            for (const [index, line] of lines.entries()) {
                const location = `${file}:${index + 1}`;
                if (disallowedDashes.test(line)) violations.push(`${location} contains a long dash`);
                if (enforceOrthography && disallowedPersian.test(line)) violations.push(`${location} has a Persian spelling violation`);
                if (isCatalog && /^\s*[\w]+:\s*['"]/u.test(line) && formalPersian.test(line)) {
                    violations.push(`${location} uses formal Persian`);
                }
            }
        }
    }
}

for (const directory of sourceRoots) scan(directory);
if (violations.length) throw new Error(violations.join('\n'));
console.log('Persian copy and dash checks passed.');
