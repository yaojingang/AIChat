import React, { useEffect, useState } from 'react';
import { NavLink, useLocation, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  LayoutDashboard,
  MessageSquare,
  Globe,
  MonitorSmartphone,
  Cpu,
  BookOpen,
  Tags,
  FileText,
  ExternalLink,
  Bot,
  KeyRound,
  Sparkles,
  BarChart3,
  Terminal,
  Users,
  UserPlus,
  LogOut,
  Menu,
  X,
} from 'lucide-react';
import { ActorInfo, apiFetch, HealthStatus, OverviewResponse, setStoredToken } from '../lib/api';
import { useSiteContext } from '../context/SiteContext';

const PAGE_TITLES: Record<string, string> = {
  '/': '总览看板',
  '/inbox': '会话协同',
  '/leads': '线索管理',
  '/analytics': '质检分析',
  '/sites': '站点接入',
  '/sandbox': '嵌入沙盒',
  '/ai-providers': '模型配置',
  '/prompts': '提示词管理',
  '/ai': '流程护栏',
  '/knowledge': '知识管理',
  '/faqs': 'FAQ 中心',
  '/keywords': '关键词库',
  '/users': '用户管理',
  '/cli': 'CLI 发布',
};

interface LayoutProps {
  children: React.ReactNode;
  toolbarActions?: React.ReactNode;
  fullHeight?: boolean;
}

export function Layout({ children, toolbarActions, fullHeight }: LayoutProps) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const { sites, selectedSiteId, selectedSite, setSelectedSiteId } = useSiteContext();
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  useEffect(() => {
    setMobileNavOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!mobileNavOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileNavOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileNavOpen]);

  const { data: meData } = useQuery({
    queryKey: ['auth-me'],
    queryFn: () => apiFetch<{ actor: ActorInfo | null }>('/api/v1/auth/me'),
    staleTime: 60_000,
  });

  const { data: overview } = useQuery({
    queryKey: ['overview-counts', selectedSiteId],
    queryFn: () =>
      apiFetch<OverviewResponse>(
        `/api/v1/dashboard/overview?range=7d${
          selectedSiteId !== 'all' ? `&siteId=${encodeURIComponent(selectedSiteId)}` : ''
        }`,
      ),
    refetchInterval: 15_000,
  });

  const { data: health } = useQuery({
    queryKey: ['system-health'],
    queryFn: () => apiFetch<HealthStatus>('/api/health'),
    refetchInterval: 20_000,
  });

  const counts = overview?.summaryCounts;
  const moduleFlags = overview?.moduleFlags;
  const faqModuleEnabled = moduleFlags?.faqModuleEnabled !== false;
  const hideFaqMenu = !faqModuleEnabled && Boolean(moduleFlags?.faqHideMenuWhenDisabled);
  const allHealthy = health?.status === 'ok' && health?.dependencies?.aiEngine === 'ok';
  const actorName = meData?.actor?.name || '管理员';
  const helpCenterHref = selectedSite?.primaryFaqDomain?.url
    ? selectedSite.primaryFaqDomain.url
    : selectedSite
      ? `/faq/site/${selectedSite.siteKey}`
      : '/faq';
  const isGlobalPlatformPage = pathname === '/cli' || pathname === '/users';

  const handleLogout = async () => {
    try {
      await apiFetch('/api/v1/auth/logout', { method: 'POST', body: '{}' });
    } catch {
      // ignore
    }
    setStoredToken(null);
    navigate('/login', { replace: true });
  };

  return (
    <div className={`shell ${mobileNavOpen ? 'nav-open' : ''}`}>
      {mobileNavOpen && (
        <div
          className="sidebar-backdrop"
          aria-hidden="true"
          onClick={() => setMobileNavOpen(false)}
        />
      )}
      <aside className={`sidebar ${mobileNavOpen ? 'is-open' : ''}`}>
        <div className="brand-header">
          <div className="brand-icon">
            <Bot size={18} />
          </div>
          <div className="brand-title">
            <strong>猎看Agent客服系统</strong>
            <small>AIChat</small>
          </div>
          <button
            type="button"
            className="sidebar-close-btn"
            aria-label="关闭导航菜单"
            onClick={() => setMobileNavOpen(false)}
          >
            <X size={16} />
          </button>
        </div>

        <div className="site-switcher-wrap" title="全局站点视角：切换后 9 大业务页面自动联动过滤与默认归属">
          <span
            className="site-switcher-dot"
            style={{ background: selectedSite ? selectedSite.themeColor : '#64748B' }}
          />
          <select
            className="site-switcher-select"
            aria-label="切换全局站点视角"
            value={selectedSiteId}
            onChange={(e) => setSelectedSiteId(e.target.value)}
          >
            <option value="all">全部站点（{sites.length}）</option>
            {sites.map((s) => (
              <option key={s.id} value={s.id}>
                {s.shortName || s.name}
                {s.isDemo ? ' [示例]' : ''}
              </option>
            ))}
          </select>
        </div>

        <nav className="nav-wrap">
          <div className="nav-group">运营协同</div>
          <NavLink to="/" end className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
            <LayoutDashboard size={16} />
            <span>总览看板</span>
          </NavLink>
          <NavLink to="/inbox" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
            <MessageSquare size={16} />
            <span>会话协同</span>
            {counts && counts.pendingHandoff > 0 && (
              <span className="nav-badge warn num">{counts.pendingHandoff}</span>
            )}
          </NavLink>
          <NavLink to="/leads" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
            <UserPlus size={16} />
            <span>线索管理</span>
            {counts && (counts.newLeads ?? 0) > 0 ? (
              <span className="nav-badge warn num">{counts.newLeads}</span>
            ) : (
              counts && (counts.totalLeads ?? 0) > 0 && (
                <span className="nav-badge num">{counts.totalLeads}</span>
              )
            )}
          </NavLink>
          <NavLink to="/analytics" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
            <BarChart3 size={16} />
            <span>质检分析</span>
            {counts && (counts.knowledgeGaps ?? 0) > 0 && (
              <span className="nav-badge warn num">{counts.knowledgeGaps}</span>
            )}
          </NavLink>

          <div className="nav-group">渠道接入</div>
          <NavLink to="/sites" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
            <Globe size={16} />
            <span>站点接入</span>
            {counts && <span className="nav-badge num">{counts.totalSites}</span>}
          </NavLink>
          <NavLink to="/sandbox" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
            <MonitorSmartphone size={16} />
            <span>嵌入沙盒</span>
          </NavLink>

          <div className="nav-group">智能能力</div>
          <NavLink to="/ai-providers" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
            <KeyRound size={16} />
            <span>模型配置</span>
            {counts && <span className="nav-badge num">{counts.aiProviders ?? 0}</span>}
          </NavLink>
          <NavLink to="/prompts" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
            <Sparkles size={16} />
            <span>提示词管理</span>
            {counts && counts.totalPrompts !== undefined && (
              <span className="nav-badge num">{counts.totalPrompts}</span>
            )}
          </NavLink>
          <NavLink to="/ai" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
            <Cpu size={16} />
            <span>流程护栏</span>
            {counts && <span className="nav-badge num">{counts.activeProcedures}</span>}
          </NavLink>
          <NavLink to="/knowledge" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
            <BookOpen size={16} />
            <span>知识管理</span>
            {counts && <span className="nav-badge num">{counts.totalKnowledgeSources}</span>}
          </NavLink>
          {!hideFaqMenu && (
            <NavLink to="/faqs" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
              <FileText size={16} />
              <span>FAQ 中心</span>
              {!faqModuleEnabled ? (
                <span className="nav-badge">已停用</span>
              ) : counts && (counts.pendingFaqReviews ?? 0) > 0 ? (
                <span className="nav-badge warn num">{counts.pendingFaqReviews}</span>
              ) : (
                counts && counts.totalFaqs !== undefined && (
                  <span className="nav-badge brand num">{counts.totalFaqs}</span>
                )
              )}
            </NavLink>
          )}
          <NavLink to="/keywords" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
            <Tags size={16} />
            <span>关键词库</span>
            {counts && counts.totalKeywords !== undefined && (
              <span className="nav-badge num">{counts.totalKeywords}</span>
            )}
          </NavLink>

          <div className="nav-group">系统运维</div>
          <NavLink to="/users" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
            <Users size={16} />
            <span>用户管理</span>
            {counts && (counts.totalUsers ?? 0) > 0 && (
              <span className="nav-badge num">{counts.totalUsers}</span>
            )}
          </NavLink>
          {!hideFaqMenu && (
            <a
              className="nav-link"
              href={helpCenterHref}
              target="_blank"
              rel="noreferrer"
              title={
                selectedSite?.primaryFaqDomain?.url
                  ? `打开「${selectedSite.name}」独立域名帮助中心 (${selectedSite.primaryFaqDomain.domain})`
                  : selectedSite
                    ? `打开「${selectedSite.name}」专属公开 FAQ 帮助页`
                    : '打开全租户公开 FAQ 帮助中心'
              }
            >
              <ExternalLink size={15} />
              <span>帮助中心</span>
            </a>
          )}
          <NavLink to="/cli" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
            <Terminal size={16} />
            <span>CLI 发布</span>
            {counts && (counts.cliDevices ?? 0) > 0 && (
              <span className="nav-badge num">{counts.cliDevices}</span>
            )}
          </NavLink>
          <a className="nav-link" href="/api/docs" target="_blank" rel="noreferrer">
            <ExternalLink size={15} />
            <span>接口文档</span>
          </a>
        </nav>

        <div className="sidebar-footer">
          <div className="health-strip" title="PostgreSQL / Redis / MinIO / AI Engine 实时连通状态">
            <span>
              <i className={`dot ${allHealthy ? 'dot-green' : 'dot-amber'}`} />
              {allHealthy ? '全栈服务在线' : '检测服务中'}
            </span>
            <span className="num" style={{ color: 'var(--color-faint)' }}>
              {health?.dependencies?.aiEngineMode?.includes('llm') ? 'LLM' : 'RAG'}
            </span>
          </div>
          <div className="account-row" style={{ justifyContent: 'space-between' }}>
            <button
              type="button"
              onClick={() => navigate('/users')}
              title="前往用户管理与密码设置"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                border: 'none',
                background: 'transparent',
                padding: 0,
                cursor: 'pointer',
                textAlign: 'left',
              }}
            >
              <div className="avatar">{actorName.slice(0, 2)}</div>
              <div style={{ lineHeight: 1.25 }}>
                <div style={{ fontWeight: 600, fontSize: 12.5, color: 'var(--color-ink)' }}>{actorName}</div>
                <div style={{ fontSize: 11, color: 'var(--status-green)' }}>在线</div>
              </div>
            </button>
            <button
              type="button"
              className="btn btn-sm"
              title="退出登录"
              onClick={handleLogout}
              style={{ padding: '4px 6px' }}
            >
              <LogOut size={13} />
            </button>
          </div>
        </div>
      </aside>

      <div className="workspace">
        <header className="toolbar">
          <div className="toolbar-left">
            <button
              type="button"
              className="mobile-menu-btn"
              aria-label="打开导航菜单"
              aria-expanded={mobileNavOpen}
              onClick={() => setMobileNavOpen(true)}
            >
              <Menu size={18} />
            </button>
            <h1>{PAGE_TITLES[pathname] || '猎看Agent客服系统'}</h1>
            {isGlobalPlatformPage ? (
              <span className="site-context-pill global">平台全局运维</span>
            ) : selectedSite ? (
              <span className="site-context-pill">
                <i className="dot" style={{ background: selectedSite.themeColor, marginRight: 0 }} />
                <span className="site-context-name">{selectedSite.name}</span>
                {selectedSite.isDemo && <em className="demo-mini-tag">示例</em>}
                <button
                  type="button"
                  className="site-context-clear"
                  title="切回全部站点视角"
                  onClick={() => setSelectedSiteId('all')}
                >
                  <X size={12} />
                </button>
              </span>
            ) : null}
          </div>
          {toolbarActions && <div className="toolbar-actions">{toolbarActions}</div>}
        </header>
        <main className="main-scroll">
          <div className={`main-container ${fullHeight ? 'full' : ''}`}>{children}</div>
        </main>
      </div>
    </div>
  );
}
