import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import {
  GuideArtworkFiles,
  IconChevronLeftOutlineRegular,
  IconChecklistOutlineRegular,
  IconClockOutlineRegular,
  IconCloseOutlineRegular,
  IconCompareSplitOutlineRegular,
  IconCopyOutlineRegular,
  IconDatabaseOutlineRegular,
  IconDownloadOutlineRegular,
  IconFolderCloseRegular,
  IconFullscreenOutlineRegular,
  IconLightOutlineRegular,
  IconPaperclipOutlineRegular,
  IconPanelLeftOutlineRegular,
  IconPlanOutlineRegular,
  IconSearchOutlineRegular,
  IconSettingsOutlineRegular,
  Menu,
  PluginArtworkTerminal,
  Tooltip,
  type MenuEntry,
} from '../../vendor/primitives/index.ts';
import { authFetch } from '../lib/auth.ts';
import { store, shallowEqual, useAppSelector } from '../lib/store.ts';
import { translator, type Translate } from '../lib/i18n.ts';
import { workspaceApiPath, type WorkspaceFileEntry } from '../lib/wire.ts';
import {
  activeTab,
  type RightPanelIntent,
  type RightPanelLayout,
  type RightTab,
} from '../lib/right-panel-tabs.ts';
import { TrajectoryView } from './TrajectoryView.tsx';
import { WorkspaceFilePreview } from './WorkspaceFilePreview.tsx';
import { filenameOf } from './preview/path.ts';
import { FileTreeMenu, type FileMenuChange, type FileMenuTarget } from './FileTreeMenu.tsx';
import { PlanPreview } from './PlanReview.tsx';
import { TeamBoardPanel } from './TeamBoardPanel.tsx';
import css from '../styles/dsh/right-panel.module.css';

function CompassGlyph({ size = 16, className }: { size?: number; className?: string }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" className={className}>
      <path d="M8 14C11.3137 14 14 11.3137 14 8C14 4.68629 11.3137 2 8 2C4.68629 2 2 4.68629 2 8C2 11.3137 4.68629 14 8 14Z" stroke="currentColor" />
      <path d="M10.6101 5.39014L8.99014 8.99014L5.39014 10.6101L7.01014 7.01014L10.6101 5.39014Z" fill="currentColor" />
    </svg>
  );
}

/** Four-tile artwork used only by the guide's More tools card. */
function MoreToolsGlyph(): ReactNode {
  return (
    <svg width="22" height="22" viewBox="0 0 22 22" fill="none" aria-hidden="true" stroke="currentColor" strokeWidth="1.38181">
      <path d="M5.45873 5.04102H7.90157C8.57615 5.04102 9.123 5.58787 9.123 6.26244V8.70528C9.123 9.37986 8.57615 9.92671 7.90157 9.92671H5.45873C4.78415 9.92671 4.2373 9.37986 4.2373 8.70528V6.26244C4.2373 5.58787 4.78415 5.04102 5.45873 5.04102Z" />
      <path d="M5.45873 12.9805H7.90157C8.57615 12.9805 9.123 13.5273 9.123 14.2019V16.6447C9.123 17.3193 8.57615 17.8662 7.90157 17.8662H5.45873C4.78415 17.8662 4.2373 17.3193 4.2373 16.6447V14.2019C4.2373 13.5273 4.78415 12.9805 5.45873 12.9805Z" />
      <path d="M13.3992 12.9805H15.842C16.5166 12.9805 17.0634 13.5273 17.0634 14.2019V16.6447C17.0634 17.3193 16.5166 17.8662 15.842 17.8662H13.3992C12.7246 17.8662 12.1777 17.3193 12.1777 16.6447V14.2019C12.1777 13.5273 12.7246 12.9805 13.3992 12.9805Z" />
      <path d="M15.0692 3.86523V6.91879M15.0692 6.91879V9.97235M15.0692 6.91879H12.0156M15.0692 6.91879H18.1227" />
    </svg>
  );
}

/** The tab is the only place a dock page names itself; the title is also its accessible name. */
function tabTitle(tab: RightTab, t: Translate): string {
  // The tab names the file itself: the session already fixes the workspace, so a
  // bare "File preview" would say nothing the user did not click.
  if (tab.kind === 'preview') return `${t('File preview')}｜${filenameOf(tab.resource.path)}`;
  if (tab.kind === 'plan') return t('Plan preview');
  if (tab.kind === 'board') return t('Team board');
  if (tab.kind === 'files') return t('Workspace files');
  if (tab.kind === 'terminal') return t('Terminal');
  if (tab.kind === 'observe') return t('Observe');
  return t('Start');
}

function tabIcon(tab: RightTab): ReactNode {
  if (tab.kind === 'guide') return <CompassGlyph size={14} className={css.tabIcon} />;
  if (tab.kind === 'plan') return <IconPlanOutlineRegular size={14} className={css.tabIcon} />;
  if (tab.kind === 'board') return <IconChecklistOutlineRegular size={14} className={css.tabIcon} />;
  if (tab.kind === 'preview') return <IconPaperclipOutlineRegular size={14} className={css.tabIcon} />;
  return null;
}

interface EntryCardProps {
  icon: ReactNode;
  title: string;
  description?: string;
  onClick: () => void;
}

function EntryCard({ icon, title, description, onClick }: EntryCardProps): ReactNode {
  return (
    <div className={css.entryCell}>
      <button type="button" className={css.entry} onClick={onClick}>
        <span className={css.entryIcon}>{icon}</span>
        <span className={css.entryText}>
          <span className={css.entryTitle}>{title}</span>
          {description !== undefined && <span className={css.entryDescription}>{description}</span>}
        </span>
      </button>
    </div>
  );
}

export function RightPanel({ layout, onAction, hasPlan = false, fullscreen, onClose, onToggleFullscreen, onOpenFile, refreshToken = 0, onFilesChanged }: {
  /** Tabs and the active tab; the caller owns the layout (one per session). */
  layout: RightPanelLayout;
  onAction: (action: RightPanelIntent) => void;
  /**
   * Whether this session has a plan to review. Only the fact travels down: the
   * document itself lives with the caller and enters through the plan tab.
   */
  hasPlan?: boolean | undefined;
  fullscreen: boolean;
  onClose: () => void;
  onToggleFullscreen: () => void;
  /** Open one workspace file in a preview tab; the caller owns the tab layout. */
  onOpenFile?: ((path: string) => void) | undefined;
  /** Bumped by the caller after a file operation, so the file page refetches. */
  refreshToken?: number | undefined;
  onFilesChanged?: ((change: FileMenuChange) => void) | undefined;
}): ReactNode {
  // The dock reads the session identity and workspace list only; selecting the
  // whole snapshot would pull the panel into every streamed turn.
  const app = useAppSelector((state) => ({
    locale: state.locale,
    workspaceId: state.workspaceId,
    sessionId: state.sessionId,
    workspaces: state.workspaces,
    theme: state.theme,
  }), shallowEqual);
  const t = useMemo(() => translator(app.locale), [app.locale]);
  const [directory, setDirectory] = useState('');
  const [search, setSearch] = useState('');
  const [files, setFiles] = useState<WorkspaceFileEntry[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesError, setFilesError] = useState('');
  const [copied, setCopied] = useState('');
  const [moreOpen, setMoreOpen] = useState(false);
  const [fileMenu, setFileMenu] = useState<FileMenuTarget | null>(null);
  const moreAnchor = useRef<HTMLButtonElement | null>(null);
  const filesTab = layout.tabs.some((tab) => tab.kind === 'files');

  useEffect(() => {
    setDirectory('');
    setSearch('');
    setCopied('');
  }, [app.workspaceId, app.sessionId]);

  useEffect(() => {
    // The listing belongs to the files tab, not to whatever is on screen: fetching
    // only while it is active would refetch the same folder on every switch back.
    if (!filesTab || app.workspaceId === null) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setFilesLoading(true);
      setFilesError('');
      const query = `${directory}${search}`;
      const params = new URLSearchParams({ query, limit: '50' });
      void authFetch(workspaceApiPath(app.workspaceId!, `files?${params.toString()}`), { signal: controller.signal })
        .then(async (response) => {
          if (!response.ok) throw new Error(t('Request failed ({status}).', { status: response.status }));
          return await response.json() as { entries?: unknown };
        })
        .then((body) => {
          if (controller.signal.aborted) return;
          setFiles(Array.isArray(body.entries)
            ? body.entries.filter((item): item is WorkspaceFileEntry =>
              typeof item === 'object' && item !== null
              && typeof (item as WorkspaceFileEntry).path === 'string'
              && typeof (item as WorkspaceFileEntry).name === 'string'
              && ((item as WorkspaceFileEntry).kind === 'file' || (item as WorkspaceFileEntry).kind === 'directory'))
            : []);
          setFilesLoading(false);
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          setFiles([]);
          setFilesLoading(false);
          setFilesError(t('Failed to load workspace files: {message}', { message: (error as Error).message }));
        });
    }, 120);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [filesTab, app.workspaceId, directory, search, t, refreshToken]);

  const openDirectory = (entry: WorkspaceFileEntry): void => {
    setDirectory(`${entry.path}/`);
    setSearch('');
    setCopied('');
  };

  const copyPath = (entry: WorkspaceFileEntry): void => {
    void navigator.clipboard?.writeText(entry.path).catch(() => undefined);
    setCopied(entry.path);
  };

  const moreItems = useMemo<MenuEntry[]>(() => [
    { id: 'settings', label: t('Settings'), icon: <IconSettingsOutlineRegular /> },
    { id: 'export', label: t('Export session'), icon: <IconDownloadOutlineRegular /> },
    { type: 'separator', id: 'theme-separator' },
    { id: 'theme', label: app.theme === 'dark' ? t('Light theme') : t('Dark theme'), icon: <IconLightOutlineRegular /> },
  ], [app.theme, t]);

  const crumb = directory === '' ? t('Workspace') : directory.replace(/\/$/, '');

  const renderPage = (tab: RightTab): ReactNode => {
    if (tab.kind === 'guide') {
      return (
        <div className={css.guide}>
          <span className={css.guideHero} aria-hidden="true"><CompassGlyph size={56} /></span>
          {hasPlan && (
            <EntryCard
              icon={<IconPlanOutlineRegular size={26} />}
              title={t('Plan review')}
              description={t('Open the last submitted plan.')}
              // The panel holds no plan body: the caller answers with the open action.
              onClick={() => { onAction({ type: 'open-plan' }); }}
            />
          )}
          <EntryCard
            icon={<IconClockOutlineRegular size={26} />}
            title={t('Observe')}
            onClick={() => { onAction({ type: 'open', tab: { id: 'observe', kind: 'observe' } }); }}
          />
          <EntryCard
            icon={<GuideArtworkFiles size={26} />}
            title={t('Workspace files')}
            description={t('Browse and reference files in this workspace.')}
            onClick={() => { onAction({ type: 'open', tab: { id: 'files', kind: 'files' } }); }}
          />
          <EntryCard
            icon={<PluginArtworkTerminal size={26} />}
            title={t('New terminal')}
            description={t('Open a terminal in this workspace.')}
            onClick={() => { onAction({ type: 'open', tab: { id: 'terminal', kind: 'terminal' } }); }}
          />
          <div className={css.entryCell}>
            <Menu
              open={moreOpen}
              onClose={() => { setMoreOpen(false); }}
              items={moreItems}
              align="end"
              minWidthFromAnchor
              anchor={(
                <button
                  ref={moreAnchor}
                  type="button"
                  className={css.entry}
                  aria-haspopup="menu"
                  aria-expanded={moreOpen}
                  onClick={() => { setMoreOpen((value) => !value); }}
                >
                  <span className={css.entryIcon}><MoreToolsGlyph /></span>
                  <span className={css.entryText}>
                    <span className={css.entryTitle}>{t('More tools')}</span>
                  </span>
                </button>
              )}
              onSelect={(id) => {
                setMoreOpen(false);
                if (id === 'settings') store.openSettings();
                else if (id === 'export') void store.exportSession('markdown');
                else if (id === 'theme') store.toggleTheme();
              }}
            />
          </div>
        </div>
      );
    }
    if (tab.kind === 'preview') return <WorkspaceFilePreview file={tab.resource} />;
    if (tab.kind === 'plan') return <PlanPreview plan={tab.plan} />;
    if (tab.kind === 'board') return <TeamBoardPanel plans={tab.plans} board={tab.board} locale={app.locale} />;
    if (tab.kind === 'observe') return <TrajectoryView />;
    if (tab.kind === 'terminal') {
      return (
        <div className={css.terminal}>
          <div className={css.terminalBar}>
            <span className={css.terminalDot} aria-hidden />
            <span>{t('Terminal')}</span>
            <button type="button" className={css.terminalBack} onClick={() => { onAction({ type: 'activate', id: 'guide' }); }}>
              {t('Return to Start')}
            </button>
          </div>
          <div className={css.terminalBody}>
            <div className={css.terminalPrompt}>
              <span aria-hidden>~/workspace $</span>
              <span className={css.terminalCaret} aria-hidden />
            </div>
            <p>{t('The terminal is not available in the web client.')}</p>
          </div>
        </div>
      );
    }
    return (
      <div className={css.files}>
        <div className={css.filesToolbar}>
          {directory !== '' && (
            <Tooltip label={t('Workspace')} side="bottom" delayMs={400}>
              <button
                type="button"
                className={css.iconButton}
                aria-label={t('Workspace')}
                onClick={() => { setDirectory(''); setSearch(''); setCopied(''); }}
              >
                <IconChevronLeftOutlineRegular size={14} />
              </button>
            </Tooltip>
          )}
          <span className={css.crumb} title={crumb}>{crumb}</span>
          <div className={css.fileSearch}>
            <IconSearchOutlineRegular size={13} />
            <input
              type="text"
              value={search}
              placeholder={t('Search workspace files…')}
              aria-label={t('Search workspace files…')}
              onChange={(event) => { setSearch(event.target.value); }}
            />
          </div>
        </div>
        <div className={css.fileList} role="list">
          {filesLoading && <div className={css.fileStatus}>{t('Loading files…')}</div>}
          {!filesLoading && filesError !== '' && <div className={css.fileError}>{filesError}</div>}
          {!filesLoading && filesError === '' && files.length === 0 && <div className={css.fileStatus}>{t('No files found.')}</div>}
          {!filesLoading && files.map((entry) => (
            <div key={`${entry.kind}:${entry.path}`} className={css.fileRowWrap} role="listitem">
              <button
                type="button"
                className={css.fileRow}
                title={entry.kind === 'directory' ? t('Open folder') : t('Open preview')}
                onClick={() => {
                  if (entry.kind === 'directory') openDirectory(entry);
                  else if (onOpenFile !== undefined) onOpenFile(entry.path);
                  else copyPath(entry);
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  setFileMenu({ path: entry.path, kind: entry.kind, x: event.clientX, y: event.clientY });
                }}
              >
                <span className={css.fileGlyph} aria-hidden>
                  {entry.kind === 'directory' ? <IconFolderCloseRegular size={16} /> : <IconPaperclipOutlineRegular size={16} />}
                </span>
                <span className={css.fileText}>
                  <span className={css.fileName}>{entry.name}</span>
                  <span className={css.filePath}>{entry.path}</span>
                </span>
                {entry.kind === 'directory' && <span className={css.fileMeta}>{t('Open folder')}</span>}
              </button>
              {entry.kind === 'file' && (
                <Tooltip label={t('Copy file path')} side="bottom" delayMs={400}>
                  <button
                    type="button"
                    className={css.fileRowAction}
                    aria-label={t('Copy file path')}
                    onClick={() => { copyPath(entry); }}
                  >
                    <IconCopyOutlineRegular size={14} />
                  </button>
                </Tooltip>
              )}
            </div>
          ))}
        </div>
        {copied !== '' && (
          <div className={css.copyStatus} role="status">
            <IconDatabaseOutlineRegular size={13} />
            <span>{t('Copied')}</span>
            <code>{copied}</code>
          </div>
        )}
      </div>
    );
  };

  return (
    <aside
      id="right-panel"
      className={clsx(css.root, fullscreen && css.fullscreen)}
      aria-label={tabTitle(activeTab(layout), t)}
      data-right-panel=""
    >
      <div className={css.tabStrip}>
        <div className={css.stripTabs} role="tablist" aria-label={t('Panel tabs')}>
          {layout.tabs.map((tab) => {
            const title = tabTitle(tab, t);
            const selected = tab.id === layout.activeId;
            return (
              // Two sibling buttons, never nested: the chip would be unclickable
              // for assistive tech if the close button lived inside the tab button.
              <div
                key={tab.id}
                role="presentation"
                data-tab-id={tab.id}
                data-active={selected ? 'true' : 'false'}
                className={css.tabSlot}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className={css.tab}
                  onClick={() => { onAction({ type: 'activate', id: tab.id }); }}
                >
                  {tabIcon(tab)}
                  <span className={css.tabLabel}>{title}</span>
                </button>
                {tab.kind !== 'guide' && (
                  <button
                    type="button"
                    className={css.tabClose}
                    aria-label={t('Close tab {title}', { title })}
                    onClick={(event) => {
                      // Closing is not selecting: keep the click on the close button.
                      event.stopPropagation();
                      onAction({ type: 'close', id: tab.id });
                    }}
                  >
                    <IconCloseOutlineRegular size={12} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
        <div className={css.stripChrome}>
          <Tooltip label={t('Open guide')} side="bottom" delayMs={400}>
            <button type="button" className={css.iconButton} aria-label={t('Open guide')} onClick={() => { onAction({ type: 'activate', id: 'guide' }); }}>
              <IconCompareSplitOutlineRegular size={14} />
            </button>
          </Tooltip>
          <Tooltip label={fullscreen ? t('Exit fullscreen') : t('Enter fullscreen')} side="bottom" delayMs={400}>
            <button type="button" className={css.iconButton} aria-label={fullscreen ? t('Exit fullscreen') : t('Enter fullscreen')} onClick={onToggleFullscreen}>
              <IconFullscreenOutlineRegular size={16} />
            </button>
          </Tooltip>
          <Tooltip label={t('Collapse panel')} side="bottom" delayMs={400}>
            <button type="button" className={css.iconButton} aria-label={t('Collapse panel')} onClick={onClose}>
              <IconPanelLeftOutlineRegular size={16} className={css.collapseGlyph} />
            </button>
          </Tooltip>
        </div>
      </div>

      {layout.tabs.map((tab) => (
        <div
          key={tab.id}
          className={css.page}
          role="tabpanel"
          aria-label={tabTitle(tab, t)}
          data-active={tab.id === layout.activeId ? 'true' : 'false'}
          hidden={tab.id !== layout.activeId}
        >
          {renderPage(tab)}
        </div>
      ))}

      {app.workspaceId !== null && app.workspaceId !== undefined && (
        <FileTreeMenu
          workspaceId={app.workspaceId}
          workspacePath={app.workspaces.find((workspace) => workspace.id === app.workspaceId)?.path ?? ''}
          target={fileMenu}
          onClose={() => { setFileMenu(null); }}
          onChanged={(change) => { onFilesChanged?.(change); }}
        />
      )}
    </aside>
  );
}
