import React, { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CheckCircle2,
  DatabaseZap,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  Upload,
  XCircle,
} from 'lucide-react';
import { Layout } from '../components/Layout';
import {
  apiFetch,
  AsyncJobItem,
  FaqCandidateItem,
  KnowledgeSourceItem,
  RagChunkHit,
  ScopeMode,
} from '../lib/api';
import { useSiteContext } from '../context/SiteContext';

const TYPE_LABELS: Record<string, string> = {
  sitemap: '站点爬虫',
  file: '文档文件',
  faq: 'FAQ 集合',
  api: '外部同步',
};

export function KnowledgePage() {
  const queryClient = useQueryClient();
  const { sites, selectedSiteId: globalSiteId, selectedSite: globalSite } = useSiteContext();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [tab, setTab] = useState<'sources' | 'faq' | 'search'>('sources');
  const [scopeMode, setScopeMode] = useState<ScopeMode>('effective');
  const [faqFilter, setFaqFilter] = useState<'all' | 'draft' | 'approved' | 'published'>('all');

  // Create text source modal
  const [showModal, setShowModal] = useState(false);
  const [title, setTitle] = useState('');
  const [type, setType] = useState<'sitemap' | 'file' | 'faq' | 'api'>('file');
  const [audience, setAudience] = useState<'public' | 'authenticated' | 'vip'>('public');
  const [selectedSiteId, setSelectedSiteId] = useState(globalSiteId);
  const [content, setContent] = useState('');

  // Hybrid search test
  const [query, setQuery] = useState('如何用一行代码接入官网？');
  const [searchSiteId, setSearchSiteId] = useState(globalSiteId);

  useEffect(() => {
    setSearchSiteId(globalSiteId);
    setSelectedSiteId(globalSiteId);
  }, [globalSiteId]);
  const [hits, setHits] = useState<RagChunkHit[]>([]);
  const [searchEngine, setSearchEngine] = useState('');
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [editingFaq, setEditingFaq] = useState<FaqCandidateItem | null>(null);
  const [editFaqQ, setEditFaqQ] = useState('');
  const [editFaqSimilar, setEditFaqSimilar] = useState('');
  const [editFaqA, setEditFaqA] = useState('');
  const [toast, setToast] = useState('');

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(''), 2800);
  };

  const scopeQs =
    globalSiteId !== 'all'
      ? `siteId=${encodeURIComponent(globalSiteId)}&scopeMode=${scopeMode}`
      : '';

  const { data: srcData } = useQuery({
    queryKey: ['knowledge-sources', globalSiteId, scopeMode],
    queryFn: () =>
      apiFetch<{
        activeEmbeddingModel: string | null;
        hasStaleEmbeddings: boolean;
        items: KnowledgeSourceItem[];
      }>(`/api/v1/knowledge/sources${scopeQs ? `?${scopeQs}` : ''}`),
  });

  const { data: faqData } = useQuery({
    queryKey: ['faq-candidates', faqFilter, globalSiteId, scopeMode],
    queryFn: () =>
      apiFetch<{ items: FaqCandidateItem[] }>(
        `/api/v1/faq/candidates?status=${faqFilter}${scopeQs ? `&${scopeQs}` : ''}`,
      ),
  });

  const { data: jobData } = useQuery({
    queryKey: ['kb-job', activeJobId],
    queryFn: () => apiFetch<{ item: AsyncJobItem }>(`/api/v1/jobs/${activeJobId}`),
    enabled: Boolean(activeJobId),
    refetchInterval: (q) => {
      const st = q.state.data?.item?.status;
      if (st === 'succeeded' || st === 'failed') {
        queryClient.invalidateQueries({ queryKey: ['knowledge-sources'] });
        queryClient.invalidateQueries({ queryKey: ['faq-candidates'] });
        queryClient.invalidateQueries({ queryKey: ['overview-counts'] });
        queryClient.invalidateQueries({ queryKey: ['sites'] });
        return false;
      }
      return 1200;
    },
  });

  const createMutation = useMutation({
    mutationFn: () =>
      apiFetch<{ chunksCreated: number; embeddedCount: number }>('/api/v1/knowledge/sources', {
        method: 'POST',
        body: JSON.stringify({
          title: title.trim(),
          type,
          audience,
          siteIds: selectedSiteId === 'all' ? [] : [selectedSiteId],
          content: content.trim() || undefined,
        }),
      }),
    onSuccess: (res) => {
      setShowModal(false);
      setTitle('');
      setContent('');
      queryClient.invalidateQueries({ queryKey: ['knowledge-sources'] });
      queryClient.invalidateQueries({ queryKey: ['overview-counts'] });
      queryClient.invalidateQueries({ queryKey: ['sites'] });
      showToast(`入库成功：${res.chunksCreated} 个切片（${res.embeddedCount} 个已向量化）`);
    },
  });

  const uploadMutation = useMutation({
    mutationFn: (file: File) => {
      const form = new FormData();
      form.append('file', file);
      if (globalSiteId !== 'all') {
        form.append('siteIds', JSON.stringify([globalSiteId]));
      }
      return apiFetch<{ chunksCreated: number; embeddedCount: number }>(
        '/api/v1/knowledge/sources/upload',
        { method: 'POST', body: form },
      );
    },
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: ['knowledge-sources'] });
      queryClient.invalidateQueries({ queryKey: ['overview-counts'] });
      queryClient.invalidateQueries({ queryKey: ['sites'] });
      showToast(
        `文档解析入库完成（归属${globalSite ? `「${globalSite.shortName}」` : '全局通用'}）：${res.chunksCreated} 切片（${res.embeddedCount} 已向量化）`,
      );
    },
    onError: (err: Error) => showToast(`上传失败：${err.message}`),
  });

  const updateScopeMutation = useMutation({
    mutationFn: ({ id, siteIds }: { id: string; siteIds: string[] }) =>
      apiFetch(`/api/v1/knowledge/sources/${id}/scope`, {
        method: 'PATCH',
        body: JSON.stringify({ siteIds }),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['knowledge-sources'] });
      queryClient.invalidateQueries({ queryKey: ['overview-counts'] });
      queryClient.invalidateQueries({ queryKey: ['sites'] });
      showToast('知识源及关联切片的生效站点已同步更新');
    },
    onError: (err: Error) => showToast(`更新失败：${err.message}`),
  });

  const syncMutation = useMutation({
    mutationFn: (id: string) =>
      apiFetch<{ embeddedCount: number; chunksCreated: number }>(
        `/api/v1/knowledge/sources/${id}/sync`,
        { method: 'POST', body: '{}' },
      ),
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: ['knowledge-sources'] });
      showToast(`索引已更新（向量化 ${res.embeddedCount}/${res.chunksCreated}）`);
    },
  });

  const reindexMutation = useMutation({
    mutationFn: () =>
      apiFetch<{ job: AsyncJobItem }>('/api/v1/knowledge/reindex', {
        method: 'POST',
        body: JSON.stringify(globalSiteId !== 'all' ? { siteId: globalSiteId } : {}),
      }),
    onSuccess: (res) => {
      setActiveJobId(res.job.id);
      showToast(
        globalSite
          ? `已启动「${globalSite.shortName}」知识库向量重建任务`
          : '已启动全库向量重建异步任务',
      );
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => apiFetch(`/api/v1/knowledge/sources/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['knowledge-sources'] });
      queryClient.invalidateQueries({ queryKey: ['overview-counts'] });
      queryClient.invalidateQueries({ queryKey: ['sites'] });
      showToast('知识源及关联切片已删除');
    },
  });

  const generateFaqMutation = useMutation({
    mutationFn: (sourceId: string) =>
      apiFetch<{ job: AsyncJobItem }>('/api/v1/faq/generate-from-source', {
        method: 'POST',
        body: JSON.stringify({ sourceId, count: 6 }),
      }),
    onSuccess: (res) => {
      setActiveJobId(res.job.id);
      setTab('faq');
      showToast('已触发 AI 从知识源提炼 FAQ 草稿');
    },
  });

  const mineFaqMutation = useMutation({
    mutationFn: () =>
      apiFetch<{ job: AsyncJobItem }>('/api/v1/faq/mine-from-conversations', {
        method: 'POST',
        body: JSON.stringify({
          days: 30,
          maxItems: 8,
          ...(globalSiteId !== 'all' ? { siteId: globalSiteId } : {}),
        }),
      }),
    onSuccess: (res) => {
      setActiveJobId(res.job.id);
      showToast(
        globalSite
          ? `正在从「${globalSite.shortName}」历史会话脱敏挖掘 FAQ 草稿...`
          : '正在对历史会话脱敏并挖掘高频 FAQ 草稿...',
      );
    },
  });

  const publishFaqMutation = useMutation({
    mutationFn: (id: string) =>
      apiFetch(`/api/v1/faq/candidates/${id}/publish`, { method: 'POST', body: '{}' }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['faq-candidates'] });
      queryClient.invalidateQueries({ queryKey: ['knowledge-sources'] });
      queryClient.invalidateQueries({ queryKey: ['overview-counts'] });
      queryClient.invalidateQueries({ queryKey: ['sites'] });
      showToast('FAQ 已发布至知识库并完成向量化，AI 客服即时生效');
    },
  });

  const updateFaqMutation = useMutation({
    mutationFn: () =>
      apiFetch(`/api/v1/faq/candidates/${editingFaq!.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          question: editFaqQ.trim(),
          similarQuestions: editFaqSimilar
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean),
          answer: editFaqA.trim(),
        }),
      }),
    onSuccess: () => {
      setEditingFaq(null);
      queryClient.invalidateQueries({ queryKey: ['faq-candidates'] });
      showToast('FAQ 草稿已保存');
    },
    onError: (err: Error) => showToast(`保存失败：${err.message}`),
  });

  const rejectFaqMutation = useMutation({
    mutationFn: (id: string) =>
      apiFetch(`/api/v1/faq/candidates/${id}/reject`, { method: 'POST', body: '{}' }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['faq-candidates'] });
      showToast('已忽略该 FAQ 草稿');
    },
  });

  const searchMutation = useMutation({
    mutationFn: () =>
      apiFetch<{ engine: string; items: RagChunkHit[] }>('/api/v1/knowledge/search', {
        method: 'POST',
        body: JSON.stringify({
          query: query.trim(),
          siteId: searchSiteId === 'all' ? undefined : searchSiteId,
          topK: 5,
        }),
      }),
    onSuccess: (res) => {
      setHits(res.items);
      setSearchEngine(res.engine);
    },
  });

  return (
    <Layout
      toolbarActions={
        <div style={{ display: 'flex', gap: 10 }}>
          <div className="seg-tabs">
            <button type="button" className={`seg-tab ${tab === 'sources' ? 'on' : ''}`} onClick={() => setTab('sources')}>
              知识源 ({srcData?.items.length || 0})
            </button>
            <button type="button" className={`seg-tab ${tab === 'faq' ? 'on' : ''}`} onClick={() => setTab('faq')}>
              FAQ 审核池 ({faqData?.items.length || 0})
            </button>
            <button type="button" className={`seg-tab ${tab === 'search' ? 'on' : ''}`} onClick={() => setTab('search')}>
              Hybrid 检索测试
            </button>
          </div>
          {tab === 'sources' && (
            <>
              <input
                ref={fileInputRef}
                type="file"
                accept=".md,.txt,.pdf,.docx"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) uploadMutation.mutate(file);
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                className="btn"
                disabled={uploadMutation.isPending}
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload size={14} /> 上传文档
              </button>
              <button
                type="button"
                className="btn"
                disabled={reindexMutation.isPending}
                onClick={() => reindexMutation.mutate()}
              >
                <DatabaseZap size={14} /> 重建向量索引
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  setSelectedSiteId(globalSiteId);
                  setShowModal(true);
                }}
              >
                <Plus size={15} /> 添加知识源
              </button>
            </>
          )}
          {tab === 'faq' && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={mineFaqMutation.isPending}
              onClick={() => mineFaqMutation.mutate()}
            >
              <Sparkles size={14} /> 从历史会话挖掘 FAQ
            </button>
          )}
        </div>
      }
    >
      {jobData?.item && (
        <div
          className="panel"
          style={{ padding: '10px 16px', marginBottom: 14, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}
        >
          <span>
            异步任务 <code>{jobData.item.type}</code> · 状态：<strong>{jobData.item.status}</strong>（{jobData.item.progressPct}%）
            {jobData.item.errorMessage && ` · 错误: ${jobData.item.errorMessage}`}
          </span>
          {(jobData.item.status === 'succeeded' || jobData.item.status === 'failed') && (
            <button type="button" className="btn btn-sm" onClick={() => setActiveJobId(null)}>关闭</button>
          )}
        </div>
      )}

      {srcData?.hasStaleEmbeddings && (
        <div
          className="panel"
          style={{
            padding: '10px 16px',
            marginBottom: 14,
            background: '#FFFBE6',
            borderColor: '#FFE58F',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
          }}
        >
          <span>
            检测到当前 Embedding 模型已切换为 <code>{srcData.activeEmbeddingModel}</code>，部分历史切片尚未按新模型向量化。
          </span>
          <button type="button" className="btn btn-sm btn-primary" onClick={() => reindexMutation.mutate()}>
            立即重建全库向量
          </button>
        </div>
      )}

      {tab === 'sources' && (
        <section className="panel">
          <div className="panel-head" style={{ flexWrap: 'wrap', gap: 10 }}>
            <h2>知识源台账 ({srcData?.items.length || 0})</h2>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              {globalSiteId !== 'all' && (
                <div className="scope-pills">
                  {(
                    [
                      ['effective', '全部生效'],
                      ['exclusive', '仅本站专属'],
                      ['global', '仅全局通用'],
                    ] as const
                  ).map(([k, lbl]) => (
                    <button
                      key={k}
                      type="button"
                      className={`scope-pill-btn ${scopeMode === k ? 'active' : ''}`}
                      onClick={() => setScopeMode(k)}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              )}
              <span className="badge badge-blue">
                向量模型：{srcData?.activeEmbeddingModel || '未配置（BM25+Trgm 降级）'}
              </span>
            </div>
          </div>
          <table className="data-table">
            <thead>
              <tr>
                <th>知识源</th>
                <th>类型 / 权限</th>
                <th>生效站点</th>
                <th>切片 / 向量状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {(srcData?.items || []).map((s) => (
                <tr key={s.id}>
                  <td>
                    <div style={{ fontWeight: 600 }}>{s.title}</div>
                    <div style={{ fontSize: 11, color: 'var(--color-faint)', wordBreak: 'break-all' }}>{s.sourceUrl}</div>
                  </td>
                  <td>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <span className="badge badge-gray">{TYPE_LABELS[s.type] || s.type}</span>
                      <span className={`badge ${s.audience === 'public' ? 'badge-green' : 'badge-purple'}`}>
                        {s.audience === 'public' ? '公开访客' : '已认证客户'}
                      </span>
                    </div>
                  </td>
                  <td>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                        {s.siteIds.length === 0 ? (
                          <span className="badge badge-gray">全局通用</span>
                        ) : (
                          s.siteNames.map((sn) => (
                            <span key={sn} className="badge badge-blue">
                              {sn}
                            </span>
                          ))
                        )}
                      </div>
                      <select
                        className="select"
                        style={{ height: 26, fontSize: 11, padding: '0 26px 0 7px', width: 'auto', maxWidth: 150 }}
                        title="调整该知识源及所有切片的生效站点"
                        value={
                          s.siteIds.length === 0
                            ? 'all'
                            : s.siteIds.length > 1
                              ? '__multi__'
                              : s.siteIds[0]
                        }
                        onChange={(e) => {
                          if (e.target.value === '__multi__') return;
                          updateScopeMutation.mutate({
                            id: s.id,
                            siteIds: e.target.value === 'all' ? [] : [e.target.value],
                          });
                        }}
                      >
                        {s.siteIds.length > 1 && (
                          <option value="__multi__" disabled>
                            多站点 ({s.siteIds.length})
                          </option>
                        )}
                        <option value="all">全局通用</option>
                        {sites.map((st) => (
                          <option key={st.id} value={st.id}>
                            仅 {st.shortName}
                          </option>
                        ))}
                      </select>
                    </div>
                  </td>
                  <td className="num" style={{ whiteSpace: 'nowrap' }}>
                    <div style={{ fontWeight: 600 }}>{s.chunkCount} 切片</div>
                    <div style={{ fontSize: 11, color: 'var(--color-faint)', marginTop: 2 }}>
                      已向量化 {s.embeddedChunks ?? 0}
                    </div>
                    {s.staleEmbedding && <span className="badge badge-amber" style={{ marginTop: 3 }}>待重建向量</span>}
                  </td>
                  <td>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="btn btn-sm btn-soft"
                        title="用 AI 从该文档生成 FAQ 草稿"
                        onClick={() => generateFaqMutation.mutate(s.id)}
                      >
                        <Sparkles size={13} /> 生成 FAQ
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        title="重新切片与向量化"
                        onClick={() => syncMutation.mutate(s.id)}
                      >
                        <RefreshCw size={13} />
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        title="删除"
                        onClick={() => deleteMutation.mutate(s.id)}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
              {(srcData?.items || []).length === 0 && (
                <tr>
                  <td colSpan={5} style={{ textAlign: 'center', padding: 34, color: 'var(--color-faint)' }}>
                    尚未入库任何知识源。点击右上角「上传文档」（支持 MD/TXT/PDF/DOCX）或「添加知识源」即可自动切片并向量化。
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </section>
      )}

      {tab === 'faq' && (
        <section className="panel">
          <div className="panel-head">
            <h2>AI FAQ 候选审核池（强制 PII 脱敏 · 审阅后一键发布入库）</h2>
            <div className="seg-tabs">
              {(['all', 'draft', 'published'] as const).map((st) => (
                <button
                  key={st}
                  type="button"
                  className={`seg-tab ${faqFilter === st ? 'on' : ''}`}
                  onClick={() => setFaqFilter(st)}
                >
                  {st === 'all' ? '全部' : st === 'draft' ? '待审核' : '已发布'}
                </button>
              ))}
            </div>
          </div>
          <table className="data-table">
            <thead>
              <tr>
                <th>标准问题与相似问</th>
                <th>标准答复</th>
                <th>归属站点 / 来源</th>
                <th>状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {(faqData?.items || []).map((f) => (
                <tr key={f.id}>
                  <td style={{ maxWidth: 260 }}>
                    <div style={{ fontWeight: 600 }}>{f.question}</div>
                    {f.similarQuestions.length > 0 && (
                      <div style={{ fontSize: 11, color: 'var(--color-faint)', marginTop: 4 }}>
                        相似问：{f.similarQuestions.join(' / ')}
                      </div>
                    )}
                  </td>
                  <td style={{ maxWidth: 360, fontSize: 12, lineHeight: 1.5 }}>{f.answer}</td>
                  <td>
                    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginBottom: 4 }}>
                      {!f.siteIds || f.siteIds.length === 0 ? (
                        <span className="badge badge-gray">全局通用</span>
                      ) : (
                        (f.siteNames || f.siteIds).map((sn) => (
                          <span key={sn} className="badge badge-blue">
                            {sn}
                          </span>
                        ))
                      )}
                    </div>
                    <span className="badge badge-gray">{f.originType}</span>
                    {f.duplicateScore !== null && f.duplicateScore >= 0.85 && (
                      <div style={{ marginTop: 4 }}>
                        <span className="badge badge-amber num">
                          疑似重复 {(f.duplicateScore * 100).toFixed(0)}%
                        </span>
                      </div>
                    )}
                  </td>
                  <td>
                    <span
                      className={`badge ${
                        f.status === 'published'
                          ? 'badge-green'
                          : f.status === 'rejected'
                            ? 'badge-gray'
                            : 'badge-amber'
                      }`}
                    >
                      {f.status}
                    </span>
                  </td>
                  <td>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {f.status !== 'published' && (
                        <>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => {
                              setEditingFaq(f);
                              setEditFaqQ(f.question);
                              setEditFaqSimilar(f.similarQuestions.join('\n'));
                              setEditFaqA(f.answer);
                            }}
                          >
                            编辑
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            onClick={() => publishFaqMutation.mutate(f.id)}
                          >
                            <CheckCircle2 size={13} /> 发布入库
                          </button>
                        </>
                      )}
                      {f.status === 'draft' && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => rejectFaqMutation.mutate(f.id)}
                        >
                          <XCircle size={13} /> 忽略
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
              {(!faqData || faqData.items.length === 0) && (
                <tr>
                  <td colSpan={5} style={{ textAlign: 'center', padding: 30, color: 'var(--color-faint)' }}>
                    暂无 FAQ 候选记录。可在「知识源」中对任意文档点击「生成 FAQ」，或点击右上角「从历史会话挖掘 FAQ」。
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </section>
      )}

      {tab === 'search' && (
        <section className="panel">
          <div className="panel-head">
            <h2>Hybrid Search 检索测试台</h2>
            {searchEngine && <span className="badge badge-green">{searchEngine}</span>}
          </div>
          <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div>
              <label className="field-label">检索问题</label>
              <input
                className="input"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && query.trim()) searchMutation.mutate();
                }}
              />
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', gap: 8 }}>
              <select className="select" value={searchSiteId} onChange={(e) => setSearchSiteId(e.target.value)}>
                <option value="all">全部站点范围</option>
                {sites.map((s) => (
                  <option key={s.id} value={s.id}>仅限站点：{s.name}</option>
                ))}
              </select>
              <button
                type="button"
                className="btn btn-primary"
                disabled={!query.trim() || searchMutation.isPending}
                onClick={() => searchMutation.mutate()}
              >
                <Search size={14} /> 执行混合检索
              </button>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 4 }}>
              {hits.map((h) => (
                <div
                  key={h.chunkId}
                  style={{
                    border: '1px solid var(--color-line)',
                    borderRadius: 10,
                    padding: 12,
                    background: '#FAFBFD',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <strong style={{ fontSize: 12.5 }}>{h.sourceTitle}</strong>
                    <span className="badge badge-blue num">综合分 {h.score}</span>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--color-ink)', lineHeight: 1.55 }}>{h.content}</div>
                  <div className="num" style={{ fontSize: 11, color: 'var(--color-faint)' }}>
                    BM25: {h.bm25Score} · 语义相似度: {h.vectorScore} · 权限: {h.audience}
                  </div>
                </div>
              ))}
              {hits.length === 0 && (
                <div style={{ color: 'var(--color-faint)', textAlign: 'center', padding: 24 }}>
                  点击「执行混合检索」，实时测试站点隔离下的 pgvector + BM25 Hybrid RAG 命中结果
                </div>
              )}
            </div>
          </div>
        </section>
      )}

      {showModal && (
        <div className="modal-backdrop" onClick={() => setShowModal(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="panel-head">
              <h3>添加知识源并自动切片向量化</h3>
              <button type="button" className="btn btn-sm" onClick={() => setShowModal(false)}>关闭</button>
            </div>
            <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div>
                <label className="field-label">知识名称</label>
                <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="例如：2026 企业版 SLA 服务等级协议" />
              </div>
              <div className="grid-2">
                <div>
                  <label className="field-label">来源类型</label>
                  <select className="select" value={type} onChange={(e) => setType(e.target.value as any)}>
                    <option value="file">文档 / Markdown</option>
                    <option value="sitemap">站点爬虫 (Sitemap)</option>
                    <option value="faq">FAQ 问答对</option>
                    <option value="api">飞书 / API 同步</option>
                  </select>
                </div>
                <div>
                  <label className="field-label">可见权限</label>
                  <select className="select" value={audience} onChange={(e) => setAudience(e.target.value as any)}>
                    <option value="public">公开访客</option>
                    <option value="authenticated">仅 HMAC 已认证客户</option>
                    <option value="vip">VIP 专属</option>
                  </select>
                </div>
              </div>
              <div>
                <label className="field-label">生效站点范围</label>
                <select className="select" value={selectedSiteId} onChange={(e) => setSelectedSiteId(e.target.value)}>
                  <option value="all">全部站点通用（含未来新增站点）</option>
                  {sites.map((s) => (
                    <option key={s.id} value={s.id}>仅 {s.name}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="field-label">知识正文内容</label>
                <textarea className="textarea" rows={5} value={content} onChange={(e) => setContent(e.target.value)} placeholder="粘贴产品说明、政策条款或 FAQ 内容..." />
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button type="button" className="btn" onClick={() => setShowModal(false)}>取消</button>
                <button type="button" className="btn btn-primary" disabled={!title.trim() || createMutation.isPending} onClick={() => createMutation.mutate()}>
                  写入知识库
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {editingFaq && (
        <div className="modal-backdrop" onClick={() => setEditingFaq(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="panel-head">
              <h3>编辑 FAQ 草稿</h3>
              <button type="button" className="btn btn-sm" onClick={() => setEditingFaq(null)}>关闭</button>
            </div>
            <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div>
                <label className="field-label">标准问题</label>
                <input className="input" value={editFaqQ} onChange={(e) => setEditFaqQ(e.target.value)} />
              </div>
              <div>
                <label className="field-label">相似问法（每行一条）</label>
                <textarea className="textarea" rows={3} value={editFaqSimilar} onChange={(e) => setEditFaqSimilar(e.target.value)} />
              </div>
              <div>
                <label className="field-label">标准答复</label>
                <textarea className="textarea" rows={5} value={editFaqA} onChange={(e) => setEditFaqA(e.target.value)} />
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button type="button" className="btn" onClick={() => setEditingFaq(null)}>取消</button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!editFaqQ.trim() || !editFaqA.trim() || updateFaqMutation.isPending}
                  onClick={() => updateFaqMutation.mutate()}
                >
                  保存修改
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {toast && <div className="toast">{toast}</div>}
    </Layout>
  );
}
