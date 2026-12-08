import { z } from 'zod';

export const appearanceScheme = z.enum(['system', 'light', 'dark']);
export type AppearanceScheme = z.infer<typeof appearanceScheme>;

export const appearancePrefs = z.strictObject({
    scheme: appearanceScheme,
    accent: z.enum(['teal', 'blue', 'violet', 'amber', 'rose', 'neutral', 'white', 'graphite', 'custom']),
    customAccent: z.string().regex(/^#[0-9a-f]{6}$/i),
    saturation: z.int().min(0).max(150),
    darkContrast: z.int().min(0).max(150),
    lightContrast: z.int().min(0).max(150),
    font: z.enum(['interface', 'editor']),
    interfaceSize: z.literal([12, 14, 16, 18]),
    textSize: z.literal([12, 14, 16, 18]),
    codeSize: z.literal([12, 13.5, 14, 16]),
    width: z.enum(['compact', 'standard', 'wide']),
    density: z.enum(['comfortable', 'compact']),
    motion: z.enum(['system', 'reduced']),
});

export type DesktopAppearance = z.infer<typeof appearancePrefs>;
