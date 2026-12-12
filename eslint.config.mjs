import { configs } from 'typescript-eslint';

// Desktop-reachable shared components under webview-ui/src/components/ are linted here.
const DESKTOP_COMPONENT_FILES = [
    'webview-ui/src/components/AgentNavigation.ts',
    'webview-ui/src/components/{AppUpdateButton,ApprovalCard,BackgroundTasksPanel,BranchPicker,CliQuotaBars,CompactSteps,CompletedOutcome,ComposerModelPicker,ComposerProxyPill,ComposerTextarea,DesktopHtmlRenderFrame,Dropdown,InputBar,MessageItem,MessageList,MessageText,NavigationResize,OverlayScrollbarHost,PrivateAccount,ProjectBadge,ProviderIcon,ProxyRoutePicker,QuestionCard,QueuedMessage,RenderedMarkdown,SecretRequestCard,SettingsControls,SidePanel,SubagentAvatarCircles,ToolDetails,ToolImages,UsagePage,WorkbenchToolbar,XratuLogo}.tsx',
    'webview-ui/src/components/motion/*.tsx',
];

export default [
    { ignores: ['**/out/**'] },
    ...configs.recommended.map((config) => ({
        ...config,
        files: [
            'desktop/**/*.ts',
            'desktop/**/*.tsx',
            'webview-ui/src/Desktop*.tsx',
            'webview-ui/src/ansi.ts',
            'webview-ui/src/desktopConnections.ts',
            'webview-ui/src/desktopMarkdown.ts',
            'webview-ui/src/desktopProjectIdentity.ts',
            'webview-ui/src/desktopSidebarOrder.ts',
            'webview-ui/src/desktopThemes.ts',
            'webview-ui/src/desktopThreadModel.ts',
            'webview-ui/src/keybindings.ts',
            'webview-ui/src/modelCatalogClient.ts',
            'webview-ui/src/slashCommands.ts',
            'webview-ui/src/transcriptLinks.ts',
            ...DESKTOP_COMPONENT_FILES,
            'webview-ui/src/textDirection.ts',
            'webview-ui/src/thoughtSummary.ts',
            'webview-ui/src/liveToolLabel.ts',
        ],
    })),
];
