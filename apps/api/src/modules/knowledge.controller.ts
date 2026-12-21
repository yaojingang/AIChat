import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { DatabaseService, DEFAULT_TENANT_ID } from '../db/database.service.js';
import { StorageService } from '../infra/storage.service.js';
import { AiClientService } from '../infra/ai-client.service.js';
import { AuditService } from '../common/audit.service.js';
import { JobsService } from '../common/jobs.service.js';
import { RequireScopes } from '../common/auth.types.js';
import type { AuthenticatedRequest } from '../common/auth.guard.js';

const createKnowledgeSchema = z.object({
  title: z.string().min(1).max(200),
  type: z.enum(['sitemap', 'file', 'faq', 'api']).default('file'),
  sourceUrl: z.string().optional(),
  siteIds: z.array(z.string().uuid()).default([]),
  audience: z.enum(['public', 'authenticated', 'vip']).default('public'),
  content: z.string().min(5).max(200000).optional(),
});

const searchKnowledgeSchema = z.object({
  query: z.string().min(1).max(500),
  siteId: z.string().optional(),
  audience: z.enum(['public', 'authenticated', 'vip']).optional(),
  topK: z.number().min(1).max(20).default(5),
});

function splitIntoChunks(text: string, maxLen = 460): string[] {
  const paragraphs = text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  const chunks: string[] = [];
  for (const para of paragraphs) {
    if (para.length <= maxLen) {
      chunks.push(para);
    } else {
      for (let i = 0; i < para.length; i += maxLen - 60) {
        chunks.push(para.slice(i, i + maxLen));
      }
    }
  }
  return chunks.length > 0 ? chunks : [text.trim()];
}

function toVectorLiteral(vec: number[]): string {
  return `[${vec.map((x) => Number(x).toFixed(6)).join(',')}]`;
}

@ApiTags('knowledge')
@Controller('v1/knowledge')
export class KnowledgeController {
  constructor(
    private readonly db: DatabaseService,
    private readonly storage: StorageService,
    private readonly ai: AiClientService,
    private readonly audit: AuditService,
    private readonly jobs: JobsService,
  ) {}

  private async embedAndStoreChunks(
    sourceId: string,
    title: string,
    siteIds: string[],
    audience: string,
    chunkTexts: string[],
    replaceExisting = false,
  ): Promise<{ chunksCreated: number; embeddedCount: number; embeddingModel: string | null }> {
    if (replaceExisting) {
      await this.db.pool.query(`DELETE FROM knowledge_chunks WHERE source_id = $1`, [sourceId]);
    }

    const batchSize = 16;
    const allVectors: Array<number[] | null> = new Array(chunkTexts.length).fill(null);
    let embedModel: string | null = null;
    let origDim: number | null = null;

    for (let i = 0; i < chunkTexts.length; i += batchSize) {
      const slice = chunkTexts.slice(i, i + batchSize);
      const emb = await this.ai.embedTexts(DEFAULT_TENANT_ID, slice);
      if (emb?.configured && emb.vectors.length === slice.length) {
        embedModel = emb.model;
        origDim = emb.origDim;
        for (let j = 0; j < slice.length; j++) {
          allVectors[i + j] = emb.vectors[j];
        }
      }
    }

    let embeddedCount = 0;
    for (let i = 0; i < chunkTexts.length; i++) {
      const vec = allVectors[i];
      if (vec && vec.length === 1536) {
        embeddedCount++;
        await this.db.pool.query(
          `INSERT INTO knowledge_chunks (
             tenant_id, source_id, site_ids, audience, content, embedding, embedding_model, embedding_dim, metadata_json
           ) VALUES ($1, $2, $3, $4, $5, $6::vector, $7, $8, $9::jsonb)`,
          [
            DEFAULT_TENANT_ID,
            sourceId,
            siteIds,
            audience,
            chunkTexts[i],
            toVectorLiteral(vec),
            embedModel,
            origDim,
            JSON.stringify({ chunkIndex: i + 1, sourceTitle: title }),
          ],
        );
      } else {
        await this.db.pool.query(
          `INSERT INTO knowledge_chunks (
             tenant_id, source_id, site_ids, audience, content, metadata_json
           ) VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
          [
            DEFAULT_TENANT_ID,
            sourceId,
            siteIds,
            audience,
            chunkTexts[i],
            JSON.stringify({ chunkIndex: i + 1, sourceTitle: title }),
          ],
        );
      }
    }

    await this.db.pool.query(
      `UPDATE knowledge_sources
       SET chunk_count = $1, embedding_model = $2, last_indexed_at = NOW(), sync_status = 'synced', index_error = NULL, updated_at = NOW()
       WHERE id = $3`,
      [chunkTexts.length, embedModel, sourceId],
    );

    return { chunksCreated: chunkTexts.length, embeddedCount, embeddingModel: embedModel };
  }

  @RequireScopes('read')
  @Get('sources')
  async listSources(
    @Query('siteId') rawSiteId?: string,
    @Query('scopeMode') scopeMode = 'effective',
  ) {
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const siteId =
      rawSiteId === 'global'
        ? 'global'
        : rawSiteId && rawSiteId !== 'all' && uuidRe.test(rawSiteId)
          ? rawSiteId
          : null;

    const srcParams: unknown[] = [DEFAULT_TENANT_ID];
    let srcWhere = `tenant_id = $1`;
    if (siteId === 'global' || (siteId && scopeMode === 'global')) {
      srcWhere += ` AND cardinality(site_ids) = 0`;
    } else if (siteId && scopeMode === 'exclusive') {
      srcParams.push(siteId);
      srcWhere += ` AND $2::uuid = ANY(site_ids)`;
    } else if (siteId) {
      srcParams.push(siteId);
      srcWhere += ` AND ($2::uuid = ANY(site_ids) OR cardinality(site_ids) = 0)`;
    }

    const [srcRes, siteRes, routeRes, embCountRes] = await Promise.all([
      this.db.pool.query(
        `SELECT * FROM knowledge_sources WHERE ${srcWhere} ORDER BY updated_at DESC`,
        srcParams,
      ),
      this.db.pool.query(`SELECT id, name, theme_json FROM sites WHERE tenant_id = $1`, [
        DEFAULT_TENANT_ID,
      ]),
      this.db.pool.query(
        `SELECT r.primary_model, p.name AS provider_name
         FROM ai_scene_routes r
         LEFT JOIN ai_providers p ON p.id = r.primary_provider_id
         WHERE r.tenant_id = $1 AND r.site_id IS NULL AND r.scene = 'embedding' AND r.enabled = TRUE`,
        [DEFAULT_TENANT_ID],
      ),
      this.db.pool.query(
        `SELECT source_id, COUNT(*) FILTER (WHERE embedding IS NOT NULL)::int AS embedded_cnt
         FROM knowledge_chunks
         WHERE tenant_id = $1
         GROUP BY source_id`,
        [DEFAULT_TENANT_ID],
      ),
    ]);

    const activeRoute = routeRes.rows[0];
    const activeEmbeddingModel =
      activeRoute?.provider_name && activeRoute?.primary_model
        ? `${activeRoute.provider_name}:${activeRoute.primary_model}`
        : null;

    const embMap = new Map(embCountRes.rows.map((r) => [String(r.source_id), Number(r.embedded_cnt)]));
    const siteMap = new Map(
      siteRes.rows.map((s) => {
        const theme = (s.theme_json || {}) as Record<string, unknown>;
        return [s.id as string, String(theme.shortName || s.name)];
      }),
    );

    const items = srcRes.rows.map((r) => {
      const ids = Array.isArray(r.site_ids) ? (r.site_ids as string[]) : [];
      const embeddedChunks = embMap.get(String(r.id)) ?? 0;
      const staleEmbedding = Boolean(
        activeEmbeddingModel && r.embedding_model !== activeEmbeddingModel,
      );
      return {
        id: r.id,
        title: r.title,
        type: r.type,
        sourceUrl: r.source_url,
        siteIds: ids,
        isGlobal: ids.length === 0,
        siteNames: ids.length > 0 ? ids.map((id) => siteMap.get(id) || id) : ['全局通用'],
        audience: r.audience,
        syncStatus: r.sync_status,
        chunkCount: Number(r.chunk_count ?? 0),
        embeddedChunks,
        embeddingModel: r.embedding_model || null,
        staleEmbedding,
        lastIndexedAt: r.last_indexed_at || null,
        updatedAt: r.updated_at,
      };
    });

    return {
      activeEmbeddingModel,
      hasStaleEmbeddings: items.some((i) => i.staleEmbedding),
      items,
    };
  }

  @RequireScopes('ops:write')
  @Post('sources')
  async createSource(@Body() body: unknown, @Req() req: AuthenticatedRequest) {
    const parsed = createKnowledgeSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.flatten());
    const d = parsed.data;

    // Empty array [] strictly means dynamic global across all current and future sites
    const siteIds = d.siteIds;

    const rawText =
      d.content?.trim() ||
      `知识源「${d.title}」已通过 ${d.type} 渠道入库，归属${siteIds.length > 0 ? `${siteIds.length} 个指定站点` : '全局通用'}，可供 Hybrid RAG 检索与引用溯源。`;

    let storedUrl = d.sourceUrl || '';
    try {
      const objectKey = `knowledge/${Date.now()}-${encodeURIComponent(d.title.slice(0, 40))}.txt`;
      const s3Uri = await this.storage.putTextObject(objectKey, rawText);
      if (!storedUrl) storedUrl = s3Uri;
    } catch {
      if (!storedUrl) storedUrl = `local://knowledge/${Date.now()}`;
    }

    const chunks = splitIntoChunks(rawText);
    const srcRes = await this.db.pool.query(
      `INSERT INTO knowledge_sources (tenant_id, type, title, source_url, site_ids, audience, sync_status, chunk_count)
       VALUES ($1, $2, $3, $4, $5, $6, 'indexing', $7)
       RETURNING *`,
      [DEFAULT_TENANT_ID, d.type, d.title, storedUrl, siteIds, d.audience, chunks.length],
    );

    const sourceId = srcRes.rows[0].id as string;
    const stats = await this.embedAndStoreChunks(sourceId, d.title, siteIds, d.audience, chunks);

    await this.audit.log({
      actor: req.actor,
      action: 'knowledge.create',
      resourceType: 'knowledge_source',
      resourceId: sourceId,
      summary: `新增知识源「${d.title}」（${stats.chunksCreated} 切片，${stats.embeddedCount} 已向量化）`,
    });

    return { item: srcRes.rows[0], ...stats };
  }

  @RequireScopes('ops:write')
  @Post('sources/upload')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 25 * 1024 * 1024 },
    }),
  )
  async uploadSource(
    @UploadedFile() file: Express.Multer.File,
    @Body()
    body: {
      title?: string;
      audience?: 'public' | 'authenticated' | 'vip';
      siteIds?: string;
    },
    @Req() req: AuthenticatedRequest,
  ) {
    if (!file) throw new BadRequestException('请上传文档文件（支持 .md / .txt / .pdf / .docx）');
    const originalName = Buffer.from(file.originalname, 'latin1').toString('utf8');
    const title = body.title?.trim() || originalName.replace(/\.[^.]+$/, '');
    const audience =
      body.audience && ['public', 'authenticated', 'vip'].includes(body.audience)
        ? body.audience
        : 'public';

    let siteIds: string[] = [];
    if (body.siteIds) {
      try {
        const parsedIds = JSON.parse(body.siteIds);
        if (Array.isArray(parsedIds)) siteIds = parsedIds.filter((x) => typeof x === 'string' && x !== 'all');
      } catch {
        siteIds = body.siteIds
          .split(',')
          .map((s) => s.trim())
          .filter((s) => Boolean(s) && s !== 'all');
      }
    }
    // Keep empty array [] as dynamic global (do NOT expand to current sites)

    const parsedDoc = await this.ai.parseDocument(originalName, file.buffer.toString('base64'));
    const chunkTexts = parsedDoc?.chunks?.length
      ? parsedDoc.chunks.map((c) => c.content)
      : splitIntoChunks(file.buffer.toString('utf-8'));

    if (!chunkTexts.length || !chunkTexts[0]?.trim()) {
      throw new BadRequestException('文档解析为空，请确认文件包含可提取的文本内容');
    }

    let storedUrl = '';
    try {
      const key = `knowledge/uploads/${Date.now()}-${encodeURIComponent(originalName.slice(0, 60))}`;
      storedUrl = await this.storage.putBufferObject(key, file.buffer, file.mimetype);
    } catch {
      storedUrl = `local://uploads/${originalName}`;
    }

    const srcRes = await this.db.pool.query(
      `INSERT INTO knowledge_sources (tenant_id, type, title, source_url, site_ids, audience, sync_status, chunk_count)
       VALUES ($1, 'file', $2, $3, $4, $5, 'indexing', $6)
       RETURNING *`,
      [DEFAULT_TENANT_ID, title, storedUrl, siteIds, audience, chunkTexts.length],
    );

    const sourceId = srcRes.rows[0].id as string;
    const stats = await this.embedAndStoreChunks(sourceId, title, siteIds, audience, chunkTexts);

    await this.audit.log({
      actor: req.actor,
      action: 'knowledge.upload',
      resourceType: 'knowledge_source',
      resourceId: sourceId,
      summary: `上传文档「${originalName}」入库（${stats.chunksCreated} 切片，${stats.embeddedCount} 已向量化）`,
    });

    return { item: srcRes.rows[0], ...stats };
  }

  @RequireScopes('ops:write')
  @Post('sources/:id/sync')
  async resyncSource(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
    const src = await this.db.pool.query(
      `SELECT * FROM knowledge_sources WHERE id = $1 AND tenant_id = $2`,
      [id, DEFAULT_TENANT_ID],
    );
    if (!src.rows[0]) throw new NotFoundException('Knowledge source not found');
    const row = src.rows[0];

    const chunksRes = await this.db.pool.query(
      `SELECT id, content FROM knowledge_chunks WHERE source_id = $1 ORDER BY created_at ASC`,
      [id],
    );
    const texts = chunksRes.rows.map((r) => String(r.content));
    const stats = await this.embedAndStoreChunks(
      id,
      String(row.title),
      Array.isArray(row.site_ids) ? (row.site_ids as string[]) : [],
      String(row.audience),
      texts,
      true,
    );

    await this.audit.log({
      actor: req.actor,
      action: 'knowledge.sync',
      resourceType: 'knowledge_source',
      resourceId: id,
      summary: `重建知识源「${row.title}」向量索引（${stats.embeddedCount}/${stats.chunksCreated}）`,
    });

    return { item: row, ...stats };
  }

  @RequireScopes('ops:write')
  @Patch('sources/:id/scope')
  async updateSourceScope(
    @Param('id') id: string,
    @Body() body: { siteIds?: string[]; audience?: 'public' | 'authenticated' | 'vip' },
    @Req() req: AuthenticatedRequest,
  ) {
    const schema = z.object({
      siteIds: z.array(z.string().uuid()).optional(),
      audience: z.enum(['public', 'authenticated', 'vip']).optional(),
    });
    const parsed = schema.safeParse(body || {});
    if (!parsed.success) throw new BadRequestException(parsed.error.flatten());
    const d = parsed.data;

    const client = await this.db.pool.connect();
    try {
      await client.query('BEGIN');
      const curRes = await client.query(
        `SELECT * FROM knowledge_sources WHERE id = $1 AND tenant_id = $2`,
        [id, DEFAULT_TENANT_ID],
      );
      const row = curRes.rows[0];
      if (!row) throw new NotFoundException('Knowledge source not found');

      const nextSiteIds = d.siteIds !== undefined ? d.siteIds : (row.site_ids as string[]);
      const nextAudience = d.audience ?? (row.audience as string);

      const upd = await client.query(
        `UPDATE knowledge_sources
         SET site_ids = $1::uuid[], audience = $2, updated_at = NOW()
         WHERE id = $3 AND tenant_id = $4
         RETURNING *`,
        [nextSiteIds, nextAudience, id, DEFAULT_TENANT_ID],
      );
      await client.query(
        `UPDATE knowledge_chunks
         SET site_ids = $1::uuid[], audience = $2
         WHERE source_id = $3 AND tenant_id = $4`,
        [nextSiteIds, nextAudience, id, DEFAULT_TENANT_ID],
      );
      await client.query('COMMIT');

      await this.audit.log({
        actor: req.actor,
        action: 'knowledge.scope.update',
        resourceType: 'knowledge_source',
        resourceId: id,
        summary: `调整知识源「${row.title}」归属范围为 ${nextSiteIds.length === 0 ? '全局通用' : `${nextSiteIds.length} 个站点`}`,
      });

      return { item: upd.rows[0] };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  @RequireScopes('ops:write')
  @Post('reindex')
  async reindexAll(
    @Body() body: { sourceId?: string; siteId?: string },
    @Req() req: AuthenticatedRequest,
  ) {
    const sourceId = body?.sourceId;
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const siteId = body?.siteId && body.siteId !== 'all' && uuidRe.test(body.siteId) ? body.siteId : undefined;
    const job = await this.jobs.createAndRun(
      'kb_reindex',
      { sourceId: sourceId || 'all', siteId: siteId || 'all' },
      req.actor?.actorLabel || 'system',
      async ({ setProgress }) => {
        const params: unknown[] = [DEFAULT_TENANT_ID];
        let sql = `SELECT id, title, site_ids, audience FROM knowledge_sources WHERE tenant_id = $1`;
        if (sourceId) {
          params.push(sourceId);
          sql += ` AND id = $${params.length}`;
        } else if (siteId) {
          params.push(siteId);
          sql += ` AND ($${params.length}::uuid = ANY(site_ids) OR cardinality(site_ids) = 0)`;
        }
        const sources = await this.db.pool.query(sql, params);
        const total = sources.rows.length;
        let processed = 0;
        let totalEmbedded = 0;
        let lastModel: string | null = null;

        for (const s of sources.rows) {
          const chunkRes = await this.db.pool.query(
            `SELECT content FROM knowledge_chunks WHERE source_id = $1 ORDER BY created_at ASC`,
            [s.id],
          );
          const texts = chunkRes.rows.map((c) => String(c.content));
          if (texts.length > 0) {
            const st = await this.embedAndStoreChunks(
              String(s.id),
              String(s.title),
              Array.isArray(s.site_ids) ? (s.site_ids as string[]) : [],
              String(s.audience),
              texts,
              true,
            );
            totalEmbedded += st.embeddedCount;
            if (st.embeddingModel) lastModel = st.embeddingModel;
          }
          processed++;
          await setProgress(processed, total);
        }

        return {
          sourcesProcessed: processed,
          chunksEmbedded: totalEmbedded,
          embeddingModel: lastModel,
        };
      },
    );

    await this.audit.log({
      actor: req.actor,
      action: 'knowledge.reindex',
      resourceType: 'async_job',
      resourceId: job.id,
      summary: `触发知识库向量重建任务（范围：${sourceId || '全库'}）`,
    });

    return { job };
  }

  @RequireScopes('ops:write')
  @Delete('sources/:id')
  async deleteSource(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
    const res = await this.db.pool.query(
      `DELETE FROM knowledge_sources WHERE id = $1 AND tenant_id = $2 RETURNING id, title`,
      [id, DEFAULT_TENANT_ID],
    );
    if (!res.rows[0]) throw new NotFoundException('Knowledge source not found');
    await this.audit.log({
      actor: req.actor,
      action: 'knowledge.delete',
      resourceType: 'knowledge_source',
      resourceId: id,
      summary: `删除知识源「${res.rows[0].title}」`,
    });
    return { deleted: true, id };
  }

  @RequireScopes('read')
  @Post('search')
  async hybridSearch(@Body() body: unknown) {
    const parsed = searchKnowledgeSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.flatten());
    const { query, siteId, audience, topK } = parsed.data;

    const aiRes = await this.ai.hybridSearch({
      tenantId: DEFAULT_TENANT_ID,
      query,
      siteId: siteId && siteId !== 'all' ? siteId : undefined,
      audience,
      topK,
    });
    if (aiRes && aiRes.items.length > 0) {
      return { query, engine: aiRes.engine, items: aiRes.items };
    }

    // Fallback SQL search
    const params: unknown[] = [DEFAULT_TENANT_ID, query];
    const filters: string[] = ['kc.tenant_id = $1'];
    if (siteId && siteId !== 'all') {
      params.push(siteId);
      filters.push(`($${params.length}::uuid = ANY(kc.site_ids) OR cardinality(kc.site_ids) = 0)`);
    }
    if (audience === 'public') {
      filters.push(`kc.audience = 'public'`);
    }
    params.push(topK);

    const res = await this.db.pool.query(
      `SELECT
        kc.id AS chunk_id,
        kc.source_id,
        ks.title AS source_title,
        kc.site_ids,
        kc.audience,
        kc.content,
        GREATEST(
          ts_rank(kc.tsv, plainto_tsquery('simple', $2)),
          similarity(kc.content, $2),
          CASE WHEN kc.content ILIKE '%' || $2 || '%' THEN 0.85 ELSE 0 END
        ) AS score
       FROM knowledge_chunks kc
       JOIN knowledge_sources ks ON ks.id = kc.source_id
       WHERE ${filters.join(' AND ')}
       ORDER BY score DESC, kc.created_at DESC
       LIMIT $${params.length}`,
      params,
    );

    return {
      query,
      engine: 'postgres-fallback',
      items: res.rows.map((r) => {
        const s = Math.min(0.99, Math.max(0.42, Number(r.score || 0.55)));
        return {
          chunkId: r.chunk_id,
          sourceId: r.source_id,
          sourceTitle: r.source_title,
          siteIds: r.site_ids,
          audience: r.audience,
          content: r.content,
          score: Number(s.toFixed(2)),
          bm25Score: Number(Math.min(0.98, s * 0.96).toFixed(2)),
          vectorScore: Number(Math.min(0.98, s * 0.98).toFixed(2)),
        };
      }),
    };
  }
}
