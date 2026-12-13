import { BookOpen, Bot, CodeXml, Database, Globe, Layers, MessageSquare, Rocket, Terminal } from 'lucide-react';
import { useState } from 'react';
import type { ProjectedProject } from '../../../desktop/shared/contracts';
import { monogramTone, projectMonogram } from '../desktopProjectIdentity';

export const projectSymbols = {
    code: CodeXml, terminal: Terminal, globe: Globe, database: Database,
    layers: Layers, bot: Bot, rocket: Rocket, book: BookOpen,
};

export function ProjectBadge({ project, iconSize = 10 }: { project: ProjectedProject; iconSize?: number }) {
    const [failedUrl, setFailedUrl] = useState<string | null>(null);
    const icon = project.icon;
    const url = icon ? ('image' in icon ? icon.image : undefined) : project.logoUrl;
    const showLogo = !project.scratch && !!url && failedUrl !== url;
    const custom = icon && 'tone' in icon ? icon : undefined;
    const SymbolIcon = custom && 'symbol' in custom ? projectSymbols[custom.symbol] : undefined;
    return (
        <span
            className={`xratu-monogram-badge ${project.scratch ? 'is-scratch' : showLogo ? 'has-logo' : custom ? 'tone-' + custom.tone : monogramTone(project.name)}`}
            aria-hidden="true"
        >
            {project.scratch ? (
                <MessageSquare size={iconSize} />
            ) : showLogo ? (
                <img
                    src={url}
                    alt=""
                    className="xratu-project-logo-img"
                    draggable={false}
                    onError={() => setFailedUrl(url ?? null)}
                />
            ) : (
                SymbolIcon ? <SymbolIcon className="desktop-project-symbol" /> : custom && 'text' in custom ? custom.text : projectMonogram(project.name)
            )}
        </span>
    );
}
