import { ChevronRight, Download, SquareTerminal } from 'lucide-react';
import type { Locale } from '../../desktop/shared/contracts';
import type { DesktopBackgroundJobView } from '../../desktop/shared/thread-contracts';
import type { DesktopDownloadView } from '../../desktop/shared/workflow-contracts';
import { downloadStatus } from './DesktopDownloadsSurface';
import { t } from './i18n';

type WorkProps = {
    language: Locale;
    onOpen: () => void;
} & ({ download: DesktopDownloadView; job?: never } | { job: DesktopBackgroundJobView; download?: never });

export function DesktopManagedWork({ language, onOpen, download, job }: WorkProps) {
    const name = download ? download.path.split(/[\\/]/).at(-1) || download.path : job.command;
    const Icon = download ? Download : SquareTerminal;
    const live = download ? ['queued', 'downloading', 'verifying', 'retrying'].includes(download.status) : job.running;
    const failed = download ? download.status === 'failed' : job.status === 'failed' || (job.status === 'exited' && job.exitCode !== null && job.exitCode !== 0);
    const label = download ? t(downloadStatus[download.status]) : job.running ? t('bgTaskRunning')
        : job.status === 'killed' ? t('bgTaskStopped') : failed ? t('bgTaskFailed') : t('bgTaskDone');
    const progress = download?.status === 'downloading' && download.total
        ? Math.min(1, download.received / download.total) : undefined;
    return (
        <div className="desktop-agent-group desktop-managed-work" data-live={live}>
            <button type="button" className="desktop-agent-group-toggle" onClick={onOpen} title={name}>
                <Icon size={15} aria-hidden="true" />
                <span className="desktop-managed-work-name"><bdi dir="ltr">{name}</bdi></span>
                <span className="desktop-agent-group-summary desktop-managed-work-status" data-failed={failed}>
                    <span aria-live="polite">{label}</span>
                    {progress !== undefined && <span dir={language === 'fa' ? 'rtl' : 'ltr'}>
                        {new Intl.NumberFormat(language, { style: 'percent' }).format(progress)}
                    </span>}
                </span>
                <ChevronRight className="desktop-agent-chevron" size={13} aria-hidden="true" />
            </button>
        </div>
    );
}
