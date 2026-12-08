/** Rendered scan pages target this width (px) before JPEG encoding. */
export const PDF_SCAN_TARGET_WIDTH = 1200;
/** Canvas width ceiling: prevents extreme-aspect wide pages from allocating oversized RGBA buffers. */
export const PDF_SCAN_MAX_WIDTH = 2400;
/** Canvas height ceiling: a crafted extremely-tall single page would else
 *  allocate a huge RGBA buffer BEFORE any per-attachment size check runs. */
export const PDF_SCAN_MAX_HEIGHT = 4000;

export function computePdfScanLayout(baseWidth: number, baseHeight: number): {
    scale: number;
    width: number;
    height: number;
} {
    if (!Number.isFinite(baseWidth) || !Number.isFinite(baseHeight) || baseWidth <= 0 || baseHeight <= 0) {
        throw new Error('invalid pdf page dimensions');
    }
    // Allow upscaling small pages up to 2x toward target width, and always allow downscaling (< 1)
    // when a page exceeds target width or the canvas height ceiling.
    let scale = Math.min(
        2,
        PDF_SCAN_TARGET_WIDTH / baseWidth,
        PDF_SCAN_MAX_HEIGHT / baseHeight,
    );
    if (!Number.isFinite(scale) || scale <= 0) {
        throw new Error('invalid pdf scan scale');
    }
    let width = Math.max(1, Math.floor(baseWidth * scale));
    let height = Math.max(1, Math.floor(baseHeight * scale));
    if (width > PDF_SCAN_MAX_WIDTH || height > PDF_SCAN_MAX_HEIGHT) {
        scale = Math.min(scale, PDF_SCAN_MAX_WIDTH / baseWidth, PDF_SCAN_MAX_HEIGHT / baseHeight);
        width = Math.max(1, Math.floor(baseWidth * scale));
        height = Math.max(1, Math.floor(baseHeight * scale));
    }
    if (width > PDF_SCAN_MAX_WIDTH || height > PDF_SCAN_MAX_HEIGHT) {
        throw new Error('pdf page exceeds maximum canvas size');
    }
    return { scale, width, height };
}
