export function sniffImageMime(dataBase64: string): string | null {
    let head: string;
    try {
        head = atob(dataBase64.slice(0, 24));
    } catch {
        return null;
    }
    const startsWith = (sig: number[]) => sig.every((byte, index) => head.charCodeAt(index) === byte);
    if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
    if (startsWith([0xff, 0xd8, 0xff])) return 'image/jpeg';
    if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return 'image/gif';
    if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'image/webp';
    return null;
}
