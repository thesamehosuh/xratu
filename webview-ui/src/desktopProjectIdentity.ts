// Adapted from T3 Code projectIdentity.ts (MIT).
function normalizeProjectName(projectName: string): string {
  return projectName.normalize("NFKC").trim();
}

export function projectMonogram(projectName: string): string {
  const words = normalizeProjectName(projectName).match(/[\p{L}\p{N}]+/gu) ?? [];
  const firstWord = words[0];
  if (!firstWord) return "PR";

  const glyphs = Array.from(firstWord);
  const first = glyphs[0] ?? "P";
  const second =
    glyphs.slice(1).find((glyph) => /\p{N}/u.test(glyph)) ??
    (words.length > 1 ? Array.from(words.at(-1) ?? "")[0] : glyphs.at(-1)) ??
    first;
  return Array.from(`${first}${second}`.toUpperCase()).slice(0, 2).join("");
}

const MONOGRAM_TONES = ['tone-violet', 'tone-teal', 'tone-sky', 'tone-rose', 'tone-amber', 'tone-indigo'] as const;

export function monogramTone(name: string): string {
    let hash = 0;
    for (let i = 0; i < name.length; i++) hash = ((hash << 5) - hash + name.charCodeAt(i)) | 0;
    return MONOGRAM_TONES[Math.abs(hash) % MONOGRAM_TONES.length];
}
