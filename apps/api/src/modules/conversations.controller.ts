import {
  BadRequestException,
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { DatabaseService, DEFAULT_TENANT_ID } from '../db/database.service.js';
import { AiClientService } from '../infra/ai-client.service.js';
import { RealtimeGateway } from '../realtime/realtime.gateway.js';
import { AuditService } from '../common/audit.service.js';
import { RequireScopes } from '../common/auth.types.js';
import type { AuthenticatedRequest } from '../common/auth.guard.js';
import { FaqService } from './faq.service.js';

const sendMessageSchema = z.object({
  content: z.string().min(1).max(4000),
  internalNote: z.boolean().default(false),
  agentName: z.string().default('陈默 · 客服主管'),
});

@ApiTags('conversations')
@Controller('v1/conversations')
export class ConversationsController {
  constructor(
    private readonly db: DatabaseService,
    private readonly ai: AiClientService,
    private readonly realtime: RealtimeGateway,
    private readonly audit: AuditService,
    private readonly faqService: FaqService,
  ) {}

  async runConversationAnalysis(conversationId: string) {
    const convRes = await this.db.pool.query(
      `SELECT c.id, c.site_id, s.name AS site_name
       FROM conversations c
       JOIN sites s ON s.id = c.site_id
       WHERE c.id = $1 AND c.tenant_id = $2`,
      [conversationId, DEFAULT_TENANT_ID],
    );
    const conv = convRes.rows[0];
    if (!conv) throw new NotFoundException('Conversation not found');

    const msgRes = await this.db.pool.query(
      `SELECT sender_type, content, confidence, internal_note
       FROM messages
       WHERE conversation_id = $1
       ORDER BY created_at ASC`,
      [conversationId],
    );

    const analysis = await this.ai.analyzeConversation({
      tenantId: DEFAULT_TENANT_ID,
      siteId: String(conv.site_id),
      siteName: String(conv.site_name),
      conversationId,
      messages: msgRes.rows.map((m) => ({
        senderType: String(m.sender_type),
        content: String(m.content),
        confidence: m.confidence !== null ? Number(m.confidence) : null,
        internalNote: Boolean(m.internal_note),
      })),
    });

    const evalRes = await this.db.pool.query(
      `INSERT INTO qa_evaluations (
         tenant_id, conversation_id, accuracy_score, tone_score, compliance_score,
         resolved, knowledge_gap_topic, intent_category, tags_json, summary,
         reasoning, suggested_faq_question, analysis_mode
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13)
       RETURNING *`,
      [
        DEFAULT_TENANT_ID,
        conversationId,
        analysis.accuracyScore,
        analysis.toneScore,
        analysis.complianceScore,
        analysis.resolved,
        analysis.knowledgeGapTopic,
        analysis.intentCategory,
        JSON.stringify(analysis.tags),
        analysis.summary,
        analysis.reasoning,
        analysis.suggestedFaqQuestion,
        analysis.analysisMode,
      ],
    );

    await this.db.pool.query(
      `UPDATE conversations SET summary = $1, sentiment = $2, updated_at = NOW() WHERE id = $3`,
      [analysis.summary, analysis.sentiment, conversationId],
    );

    this.realtime.emitConversationUpdated(conversationId, { event: 'analyzed' });
    return { analysis, evaluationId: evalRes.rows[0].id };
  }

  @RequireScopes('read')
  @Get()
  async listConversations(
    @Query('status') status = 'all',
    @Query('siteId') siteId?: string,
    @Query('q') q?: string,
  ) {
    const params: unknown[] = [DEFAULT_TENANT_ID];
    const where: string[] = ['c.tenant_id = $1'];

    if (status && status !== 'all') {
      params.push(status);
      where.push(`c.status = $${params.length}`);
    }
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (siteId && siteId !== 'all' && uuidRe.test(siteId)) {
      params.push(siteId);
      where.push(`c.site_id = $${params.length}`);
    }
    if (q && q.trim()) {
      params.push(`%${q.trim()}%`);
      where.push(
        `(v.name ILIKE $${params.length} OR v.email ILIKE $${params.length} OR c.summary ILIKE $${params.length} OR s.name ILIKE $${params.length})`,
      );
    }

    const sql = `
      SELECT
        c.id, c.site_id, c.status, c.assignee_agent_id, c.ai_confidence_avg,
        c.sentiment, c.summary, c.resolved_by, c.lead_captured, c.entry_channel, c.updated_at,
        s.name AS site_name, s.theme_json AS site_theme_json,
        v.name AS visitor_name, v.email AS visitor_email, v.hmac_verified,
        v.visit_count, v.visitor_uid,
        v.attributes_json AS visitor_attrs, v.last_page_url,
        (
          SELECT m.content FROM messages m
          WHERE m.conversation_id = c.id
          ORDER BY m.created_at DESC
          LIMIT 1
        ) AS last_message
      FROM conversations c
      JOIN sites s ON s.id = c.site_id
      JOIN visitors v ON v.id = c.visitor_id
      WHERE ${where.join(' AND ')}
      ORDER BY
        CASE c.status WHEN 'handoff_pending' THEN 0 WHEN 'human_active' THEN 1 WHEN 'ai_active' THEN 2 ELSE 3 END,
        c.updated_at DESC
    `;

    const res = await this.db.pool.query(sql, params);
    const items = res.rows.map((r) => {
      const theme = (r.site_theme_json || {}) as Record<string, unknown>;
      const attrs = (r.visitor_attrs || {}) as Record<string, unknown>;
      return {
        id: r.id,
        siteId: r.site_id,
        siteName: r.site_name,
        siteShortName: String(theme.shortName || r.site_name),
        siteColor: String(theme.themeColor || '#0F62FE'),
        status: r.status,
        assigneeAgentId: r.assignee_agent_id,
        confidence: Number(r.ai_confidence_avg ?? 0.85),
        sentiment: r.sentiment || '平和',
        summary: r.summary || '',
        resolvedBy: r.resolved_by,
        visitorName: r.visitor_name || '匿名访客',
        visitorEmail: r.visitor_email || '未登录访客',
        hmacVerified: Boolean(r.hmac_verified),
        leadCaptured: Boolean(r.lead_captured),
        entryChannel: String(r.entry_channel || 'widget_embedded'),
        visitCount: Number(r.visit_count ?? 1),
        plan: String(attrs.plan || '标准访客'),
        dwellTime: String(attrs.dwellTime || '02分10秒'),
        currentUrl: r.last_page_url || '',
        lastMessage: r.last_message || '',
        updatedAt: r.updated_at,
      };
    });

    return { items };
  }

  @RequireScopes('read')
  @Get(':id')
  async getConversation(@Param('id') id: string) {
    const convRes = await this.db.pool.query(
      `SELECT
        c.*, s.name AS site_name, s.theme_json AS site_theme_json,
        v.name AS visitor_name, v.email AS visitor_email, v.hmac_verified,
        v.visit_count, v.visitor_uid,
        v.attributes_json AS visitor_attrs, v.last_page_url
       FROM conversations c
       JOIN sites s ON s.id = c.site_id
       JOIN visitors v ON v.id = c.visitor_id
       WHERE c.id = $1 AND c.tenant_id = $2`,
      [id, DEFAULT_TENANT_ID],
    );

    const r = convRes.rows[0];
    if (!r) throw new NotFoundException('Conversation not found');

    const [msgRes, qaRes, leadRes, historyRes] = await Promise.all([
      this.db.pool.query(
        `SELECT id, sender_type, content, citations_json, tool_calls_json, confidence, internal_note, created_at
         FROM messages WHERE conversation_id = $1 ORDER BY created_at ASC`,
        [id],
      ),
      this.db.pool.query(
        `SELECT * FROM qa_evaluations WHERE conversation_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [id],
      ),
      this.db.pool.query(
        `SELECT * FROM leads
         WHERE tenant_id = $1 AND (conversation_id = $2 OR ($3::uuid IS NOT NULL AND visitor_id = $3))
         ORDER BY updated_at DESC LIMIT 1`,
        [DEFAULT_TENANT_ID, id, r.visitor_id || null],
      ),
      this.db.pool.query(
        `SELECT c.id, c.status, c.summary, c.sentiment, c.lead_captured, c.created_at, c.updated_at,
                (SELECT COUNT(*)::int FROM messages m WHERE m.conversation_id = c.id AND m.internal_note = FALSE) AS msg_count
         FROM conversations c
         WHERE c.tenant_id = $1 AND c.visitor_id = $2
         ORDER BY c.created_at DESC
         LIMIT 20`,
        [DEFAULT_TENANT_ID, r.visitor_id],
      ),
    ]);

    const theme = (r.site_theme_json || {}) as Record<string, unknown>;
    const attrs = (r.visitor_attrs || {}) as Record<string, unknown>;
    const qa = qaRes.rows[0];
    const leadRow = leadRes.rows[0];

    return {
      item: {
        id: r.id,
        siteId: r.site_id,
        siteName: r.site_name,
        siteShortName: String(theme.shortName || r.site_name),
        siteColor: String(theme.themeColor || '#0F62FE'),
        status: r.status,
        assigneeAgentId: r.assignee_agent_id,
        confidence: Number(r.ai_confidence_avg ?? 0.85),
        sentiment: r.sentiment || '平和',
        summary: r.summary || '',
        resolvedBy: r.resolved_by,
        visitorName: r.visitor_name || '匿名访客',
        visitorEmail: r.visitor_email || '未登录访客',
        hmacVerified: Boolean(r.hmac_verified),
        leadCaptured: Boolean(r.lead_captured),
        entryChannel: String(r.entry_channel || 'widget_embedded'),
        visitCount: Number(r.visit_count ?? 1),
        visitorUid: r.visitor_uid ? String(r.visitor_uid) : null,
        plan: String(attrs.plan || '标准访客'),
        dwellTime: String(attrs.dwellTime || '02分10秒'),
        currentUrl: r.last_page_url || '',
        updatedAt: r.updated_at,
        lead: leadRow
          ? {
              id: String(leadRow.id),
              phone: String(leadRow.phone || ''),
              wechat: String(leadRow.wechat || ''),
              name: String(leadRow.name || ''),
              company: String(leadRow.company || ''),
              city: String(leadRow.city || ''),
              budget: String(leadRow.budget || ''),
              intentLevel: String(leadRow.intent_level || 'B'),
              leadScore: Number(leadRow.lead_score ?? 60),
              tags: Array.isArray(leadRow.tags_json) ? (leadRow.tags_json as string[]) : [],
              customFields:
                leadRow.custom_fields_json && typeof leadRow.custom_fields_json === 'object'
                  ? (leadRow.custom_fields_json as Record<string, string>)
                  : {},
              cleanStatus: String(leadRow.clean_status || 'pending'),
              cleanNotes: String(leadRow.clean_notes || ''),
              status: String(leadRow.status || 'new'),
              captureChannel: String(leadRow.capture_channel || 'inline_card'),
              entryChannel: String(leadRow.entry_channel || 'widget_embedded'),
              submitCount: Number(leadRow.submit_count ?? 1),
              intentSummary: String(leadRow.intent_summary || ''),
              notes: String(leadRow.notes || ''),
              updatedAt: leadRow.updated_at,
            }
          : null,
        visitorHistory: historyRes.rows.map((h) => ({
          id: String(h.id),
          status: String(h.status),
          summary: String(h.summary || ''),
          sentiment: String(h.sentiment || '平和'),
          leadCaptured: Boolean(h.lead_captured),
          messageCount: Number(h.msg_count ?? 0),
          createdAt: h.created_at,
          updatedAt: h.updated_at,
        })),
        qaEvaluation: qa
          ? {
              id: qa.id,
              accuracyScore: Number(qa.accuracy_score ?? 0),
              toneScore: Number(qa.tone_score ?? 0),
              complianceScore: qa.compliance_score !== null ? Number(qa.compliance_score) : null,
              resolved: Boolean(qa.resolved),
              intentCategory: qa.intent_category || null,
              tags: Array.isArray(qa.tags_json) ? qa.tags_json : [],
              knowledgeGapTopic: qa.knowledge_gap_topic || null,
              suggestedFaqQuestion: qa.suggested_faq_question || null,
              reasoning: qa.reasoning || null,
              analysisMode: qa.analysis_mode || 'ai',
              createdAt: qa.created_at,
            }
          : null,
        messages: msgRes.rows.map((m) => ({
          id: m.id,
          senderType: m.sender_type,
          content: m.content,
          citations: Array.isArray(m.citations_json) ? m.citations_json : [],
          toolCalls: Array.isArray(m.tool_calls_json) ? m.tool_calls_json : [],
          confidence: m.confidence !== null ? Number(m.confidence) : null,
          internalNote: Boolean(m.internal_note),
          createdAt: m.created_at,
        })),
      },
    };
  }

  @RequireScopes('ops:write')
  @Post(':id/messages')
  async sendAgentMessage(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsed = sendMessageSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.flatten());

    const exists = await this.db.pool.query(
      `SELECT id, status FROM conversations WHERE id = $1 AND tenant_id = $2`,
      [id, DEFAULT_TENANT_ID],
    );
    if (!exists.rows[0]) throw new NotFoundException('Conversation not found');

    const { content, internalNote } = parsed.data;
    const agentName = req.actor?.actorLabel || parsed.data.agentName;
    const msgRes = await this.db.pool.query(
      `INSERT INTO messages (conversation_id, sender_type, content, internal_note)
       VALUES ($1, 'agent', $2, $3)
       RETURNING *`,
      [id, content, internalNote],
    );

    if (!internalNote && exists.rows[0].status === 'handoff_pending') {
      await this.db.pool.query(
        `UPDATE conversations SET status = 'human_active', assignee_agent_id = $1, updated_at = NOW() WHERE id = $2`,
        [agentName, id],
      );
    } else {
      await this.db.pool.query(`UPDATE conversations SET updated_at = NOW() WHERE id = $1`, [id]);
    }

    await this.audit.log({
      actor: req.actor,
      action: internalNote ? 'conversations.note' : 'conversations.reply',
      resourceType: 'conversation',
      resourceId: id,
      summary: internalNote
        ? `在会话 ${id.slice(0, 8)} 添加内部备注`
        : `在会话 ${id.slice(0, 8)} 发送坐席回复`,
    });

    this.realtime.emitConversationUpdated(id, {
      event: 'agent_message',
      internalNote,
      messageId: msgRes.rows[0].id,
    });

    return {
      item: {
        id: msgRes.rows[0].id,
        senderType: msgRes.rows[0].sender_type,
        content: msgRes.rows[0].content,
        internalNote: msgRes.rows[0].internal_note,
        createdAt: msgRes.rows[0].created_at,
      },
    };
  }

  @RequireScopes('ops:write')
  @Post(':id/takeover')
  async takeover(
    @Param('id') id: string,
    @Body() body: { agentName?: string },
    @Req() req: AuthenticatedRequest,
  ) {
    const agentName = body?.agentName || req.actor?.actorLabel || '在线坐席';
    const res = await this.db.pool.query(
      `UPDATE conversations
       SET status = 'human_active', assignee_agent_id = $1, updated_at = NOW()
       WHERE id = $2 AND tenant_id = $3
       RETURNING id, status, assignee_agent_id`,
      [agentName, id, DEFAULT_TENANT_ID],
    );
    if (!res.rows[0]) throw new NotFoundException('Conversation not found');

    await this.db.pool.query(
      `INSERT INTO messages (conversation_id, sender_type, content) VALUES ($1, 'system', $2)`,
      [id, `${agentName} 已接管当前会话 · AI 退居后台 Copilot 辅助模式`],
    );

    await this.audit.log({
      actor: req.actor,
      action: 'conversations.takeover',
      resourceType: 'conversation',
      resourceId: id,
      summary: `${agentName} 接管了会话 ${id.slice(0, 8)}`,
    });

    this.realtime.emitConversationUpdated(id, { event: 'takeover', status: 'human_active' });
    return { item: res.rows[0] };
  }

  @RequireScopes('ops:write')
  @Post(':id/handback')
  async handbackToAi(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
    const res = await this.db.pool.query(
      `UPDATE conversations
       SET status = 'ai_active', assignee_agent_id = NULL, updated_at = NOW()
       WHERE id = $1 AND tenant_id = $2
       RETURNING id, status`,
      [id, DEFAULT_TENANT_ID],
    );
    if (!res.rows[0]) throw new NotFoundException('Conversation not found');

    await this.db.pool.query(
      `INSERT INTO messages (conversation_id, sender_type, content)
       VALUES ($1, 'system', '坐席已将当前会话交回 AI Agent 自动托管')`,
      [id],
    );

    await this.audit.log({
      actor: req.actor,
      action: 'conversations.handback',
      resourceType: 'conversation',
      resourceId: id,
      summary: `将会话 ${id.slice(0, 8)} 交回 AI 托管`,
    });

    this.realtime.emitConversationUpdated(id, { event: 'handback', status: 'ai_active' });
    return { item: res.rows[0] };
  }

  @RequireScopes('ops:write')
  @Post(':id/resolve')
  async resolveConversation(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
    const res = await this.db.pool.query(
      `UPDATE conversations
       SET status = 'resolved', resolved_by = COALESCE(resolved_by, 'human'), updated_at = NOW()
       WHERE id = $1 AND tenant_id = $2
       RETURNING id, status`,
      [id, DEFAULT_TENANT_ID],
    );
    if (!res.rows[0]) throw new NotFoundException('Conversation not found');

    await this.db.pool.query(
      `INSERT INTO messages (conversation_id, sender_type, content)
       VALUES ($1, 'system', '会话已标记为已解决，正在后台自动执行 AI 质检与缺口分析')`,
      [id],
    );

    await this.audit.log({
      actor: req.actor,
      action: 'conversations.resolve',
      resourceType: 'conversation',
      resourceId: id,
      summary: `将会话 ${id.slice(0, 8)} 标记为已解决`,
    });

    // Non-blocking real AI auto-analysis & FAQ evolution
    setImmediate(() => {
      this.runConversationAnalysis(id).catch((err) =>
        console.error('[omnidesk-qa] Auto analysis failed:', err),
      );
      this.faqService
        .getSettings()
        .then((settings) => {
          if (settings.moduleEnabled && settings.autoTriggerOnResolve) {
            return this.faqService.analyzeConversation(id, 'auto_on_resolve', false);
          }
          return undefined;
        })
        .catch((err) => console.error('[omnidesk-faq] Auto FAQ evolution failed:', err));
    });

    this.realtime.emitConversationUpdated(id, { event: 'resolved', status: 'resolved' });
    return { item: res.rows[0] };
  }

  @RequireScopes('ops:write')
  @Post(':id/analyze')
  async analyzeNow(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
    const result = await this.runConversationAnalysis(id);
    await this.audit.log({
      actor: req.actor,
      action: 'conversation.analyze',
      resourceType: 'conversation',
      resourceId: id,
      summary: `对会话 ${id.slice(0, 8)} 执行 AI 自动质检与摘要分析`,
    });
    return result;
  }

  @RequireScopes('ops:write')
  @Post(':id/copilot')
  async generateCopilot(@Param('id') id: string) {
    const convRes = await this.db.pool.query(
      `SELECT id, site_id FROM conversations WHERE id = $1 AND tenant_id = $2`,
      [id, DEFAULT_TENANT_ID],
    );
    if (!convRes.rows[0]) throw new NotFoundException('Conversation not found');

    const msgRes = await this.db.pool.query(
      `SELECT sender_type, content FROM messages WHERE conversation_id = $1 AND internal_note = FALSE ORDER BY created_at ASC LIMIT 20`,
      [id],
    );

    return this.ai.generateCopilot({
      tenantId: DEFAULT_TENANT_ID,
      siteId: convRes.rows[0].site_id,
      conversationId: id,
      history: msgRes.rows.map((m) => ({ sender: m.sender_type, content: m.content })),
    });
  }
}
