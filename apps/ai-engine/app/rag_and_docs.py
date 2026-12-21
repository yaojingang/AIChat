import base64
import io
import re
from typing import Any

import psycopg
from docx import Document as DocxDocument
from pypdf import PdfReader

from .gateway import DATABASE_URL, ProviderGateway


def parse_document_bytes(filename: str, content_b64: str) -> str:
    raw = base64.b64decode(content_b64)
    ext = filename.lower().rsplit(".", 1)[-1] if "." in filename else "txt"
    if ext == "pdf":
        reader = PdfReader(io.BytesIO(raw))
        pages = [page.extract_text() or "" for page in reader.pages]
        return "\n\n".join(p.strip() for p in pages if p.strip())
    if ext == "docx":
        doc = DocxDocument(io.BytesIO(raw))
        paras = [p.text.strip() for p in doc.paragraphs if p.text and p.text.strip()]
        return "\n\n".join(paras)
    # md, txt, json, csv, html fallback
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return raw.decode("gb18030", errors="ignore")


def split_semantic_chunks(text: str, max_len: int = 460, overlap: int = 60) -> list[dict[str, Any]]:
    cleaned = text.replace("\r\n", "\n").strip()
    if not cleaned:
        return []

    sections: list[tuple[str, str]] = []
    current_heading = ""
    current_lines: list[str] = []

    for line in cleaned.split("\n"):
        if re.match(r"^#{1,4}\s+.+", line.strip()):
            if current_lines:
                sections.append((current_heading, "\n".join(current_lines).strip()))
                current_lines = []
            current_heading = re.sub(r"^#{1,4}\s+", "", line.strip())
        else:
            current_lines.append(line)
    if current_lines:
        sections.append((current_heading, "\n".join(current_lines).strip()))

    chunks: list[dict[str, Any]] = []
    idx = 1
    for heading, body in sections:
        if not body:
            continue
        paragraphs = [p.strip() for p in re.split(r"\n{2,}", body) if p.strip()]
        buf = ""
        for para in paragraphs:
            candidate = f"{buf}\n\n{para}".strip() if buf else para
            if len(candidate) <= max_len:
                buf = candidate
                continue
            if buf:
                content = f"【{heading}】\n{buf}" if heading else buf
                chunks.append({"chunkIndex": idx, "sectionTitle": heading, "content": content})
                idx += 1
                buf = ""
            if len(para) <= max_len:
                buf = para
            else:
                step = max(120, max_len - overlap)
                for start in range(0, len(para), step):
                    piece = para[start : start + max_len].strip()
                    if piece:
                        content = f"【{heading}】\n{piece}" if heading else piece
                        chunks.append({"chunkIndex": idx, "sectionTitle": heading, "content": content})
                        idx += 1
        if buf:
            content = f"【{heading}】\n{buf}" if heading else buf
            chunks.append({"chunkIndex": idx, "sectionTitle": heading, "content": content})
            idx += 1

    return chunks or [{"chunkIndex": 1, "sectionTitle": "", "content": cleaned[:max_len]}]


_CN_STOP_BIGRAMS = {
    "请问", "什么", "哪些", "怎么", "如何", "可以", "能否", "是否", "一下", "我们",
    "你们", "他们", "这个", "那个", "这些", "那些", "需要", "想要",
    "了解", "咨询", "或者", "以及", "关于", "的话", "就是", "还是",
}


def _tokenize(text: str) -> list[str]:
    runs = re.findall(r"[A-Za-z0-9_\-\.]+|[\u4e00-\u9fff]{2,}", text.lower())
    seen: list[str] = []
    for run in runs:
        if re.match(r"^[a-z0-9_\-\.]+$", run):
            if len(run) >= 2 and run not in seen:
                seen.append(run)
        else:
            # For Chinese text without spaces, emit 2-char bigrams (skipping trivial stopwords)
            # so queries like "产品有哪些版本和报价" match "版本", "报价", "产品" accurately.
            if len(run) <= 4 and run not in _CN_STOP_BIGRAMS and run not in seen:
                seen.append(run)
            for i in range(len(run) - 1):
                bg = run[i : i + 2]
                if bg not in _CN_STOP_BIGRAMS and bg not in seen:
                    seen.append(bg)
    return seen[:24]


def _vector_literal(vec: list[float]) -> str:
    return "[" + ",".join(f"{x:.6f}" for x in vec) + "]"


async def hybrid_search_chunks(
    gateway: ProviderGateway,
    tenant_id: str,
    query: str,
    site_id: str | None = None,
    audience: str | None = None,
    top_k: int = 5,
    include_published_faqs: bool = True,
) -> tuple[list[dict[str, Any]], str]:
    tokens = _tokenize(query)
    q_lower = query.lower()

    # Try vector embedding if embedding route is configured
    embed_res = await gateway.embed_texts(tenant_id, [query], site_id=site_id)
    query_vec: list[float] | None = None
    embed_model: str | None = None
    if embed_res and embed_res.get("vectors"):
        query_vec = embed_res["vectors"][0]
        embed_model = embed_res.get("model")

    where_base = ["kc.tenant_id = %s"]
    filter_params: list[Any] = [tenant_id]
    if site_id:
        where_base.append("(%s::uuid = ANY(kc.site_ids) OR cardinality(kc.site_ids) = 0)")
        filter_params.append(site_id)
    if audience == "public":
        where_base.append("kc.audience = 'public'")
    where_sql = " AND ".join(where_base)

    candidates: dict[str, dict[str, Any]] = {}
    vec_rank_map: dict[str, int] = {}
    vec_sim_map: dict[str, float] = {}
    used_vector = False

    with psycopg.connect(DATABASE_URL) as conn:
        with conn.cursor() as cur:
            # 1. Vector HNSW Top-20 (strictly scoped to matching embedding_model)
            if query_vec and embed_model:
                vec_lit = _vector_literal(query_vec)
                cur.execute(
                    f"""
                    SELECT
                        kc.id::text, kc.source_id::text, ks.title, kc.site_ids::text[],
                        kc.audience, kc.content,
                        GREATEST(0.0, 1.0 - (kc.embedding <=> %s::vector)) AS vec_sim
                    FROM knowledge_chunks kc
                    JOIN knowledge_sources ks ON ks.id = kc.source_id
                    WHERE {where_sql}
                      AND kc.embedding IS NOT NULL
                      AND kc.embedding_model = %s
                    ORDER BY kc.embedding <=> %s::vector ASC
                    LIMIT 20
                    """,
                    [vec_lit, *filter_params, embed_model, vec_lit],
                )
                vec_rows = cur.fetchall()
                if vec_rows:
                    used_vector = True
                    for rank, r in enumerate(vec_rows, start=1):
                        cid = r[0]
                        vec_rank_map[cid] = rank
                        vec_sim_map[cid] = float(r[6] or 0.0)
                        candidates[cid] = {
                            "chunkId": cid,
                            "sourceId": r[1],
                            "sourceTitle": r[2] or "",
                            "sourceType": "knowledge",
                            "siteIds": r[3] or [],
                            "audience": r[4],
                            "content": r[5] or "",
                            "bm25Raw": 0.0,
                            "trgmRaw": 0.0,
                        }

            # 2. BM25 + pg_trgm + Chinese-bigram candidate boost Top-60
            token_patterns = [f"%{t}%" for t in tokens[:10]]
            cur.execute(
                f"""
                SELECT
                    kc.id::text, kc.source_id::text, ks.title, kc.site_ids::text[],
                    kc.audience, kc.content,
                    COALESCE(ts_rank(kc.tsv, plainto_tsquery('simple', %s)), 0) AS bm25,
                    COALESCE(similarity(kc.content, %s), 0) AS trgm
                FROM knowledge_chunks kc
                JOIN knowledge_sources ks ON ks.id = kc.source_id
                WHERE {where_sql}
                ORDER BY
                    (COALESCE(ts_rank(kc.tsv, plainto_tsquery('simple', %s)), 0) * 2.0 +
                     COALESCE(similarity(kc.content, %s), 0) +
                     CASE WHEN cardinality(%s::text[]) > 0
                               AND (ks.title || ' ' || kc.content) ILIKE ANY(%s::text[])
                          THEN 0.35 ELSE 0.0 END) DESC,
                    kc.created_at DESC
                LIMIT 60
                """,
                [query, query, *filter_params, query, query, token_patterns, token_patterns],
            )
            lex_rows = cur.fetchall()
            for r in lex_rows:
                cid = r[0]
                if cid not in candidates:
                    candidates[cid] = {
                        "chunkId": cid,
                        "sourceId": r[1],
                        "sourceTitle": r[2] or "",
                        "sourceType": "knowledge",
                        "siteIds": r[3] or [],
                        "audience": r[4],
                        "content": r[5] or "",
                        "bm25Raw": float(r[6] or 0.0),
                        "trgmRaw": float(r[7] or 0.0),
                    }
                else:
                    candidates[cid]["bm25Raw"] = float(r[6] or 0.0)
                    candidates[cid]["trgmRaw"] = float(r[7] or 0.0)

            # 3. Published FAQ documents direct retrieval (covers published FAQs not yet synced into knowledge_chunks)
            if include_published_faqs:
                existing_kb_source_ids = {
                    c["sourceId"] for c in candidates.values() if c.get("sourceId")
                }
                faq_where = ["fd.tenant_id = %s", "fd.status = 'published'"]
                faq_params: list[Any] = [tenant_id]
                if site_id:
                    faq_where.append("(fd.site_id = %s::uuid OR fd.site_id IS NULL)")
                    faq_params.append(site_id)
                if audience == "public":
                    faq_where.append("fd.audience = 'public'")
                faq_where_sql = " AND ".join(faq_where)
                try:
                    cur.execute(
                        f"""
                        SELECT
                            fd.id::text, fd.question, fd.answer_md, fd.category,
                            fd.site_id::text, fd.audience, fd.knowledge_source_id::text,
                            COALESCE(similarity(fd.question || ' ' || fd.answer_md, %s), 0) AS trgm
                        FROM faq_documents fd
                        WHERE {faq_where_sql}
                        ORDER BY
                            (COALESCE(similarity(fd.question || ' ' || fd.answer_md, %s), 0) +
                             CASE WHEN cardinality(%s::text[]) > 0
                                       AND (fd.question || ' ' || fd.answer_md) ILIKE ANY(%s::text[])
                                  THEN 0.45 ELSE 0.0 END) DESC,
                            fd.question_hit_count DESC
                        LIMIT 20
                        """,
                        [query, *faq_params, query, token_patterns, token_patterns],
                    )
                    for fr in cur.fetchall():
                        ks_id = fr[6]
                        if ks_id and ks_id in existing_kb_source_ids:
                            continue
                        fid = f"faq:{fr[0]}"
                        question_txt = str(fr[1] or "").strip()
                        answer_txt = str(fr[2] or "").strip()
                        content_txt = f"问：{question_txt}\n答：{answer_txt[:900]}"
                        candidates[fid] = {
                            "chunkId": fid,
                            "sourceId": fr[0],
                            "sourceTitle": f"FAQ·{question_txt[:42]}",
                            "sourceType": "faq",
                            "siteIds": [fr[4]] if fr[4] else [],
                            "audience": fr[5] or "public",
                            "content": content_txt,
                            "bm25Raw": 0.0,
                            "trgmRaw": float(fr[7] or 0.0),
                        }
                except Exception:
                    # Roll back failed sub-query so connection exits cleanly
                    try:
                        conn.rollback()
                    except Exception:
                        pass

    # Compute lexical scores & RRF fusion (Chinese-bigram friendly saturating match + content/title boost)
    lex_list = []
    for cid, c in candidates.items():
        title_lower = c["sourceTitle"].lower()
        content_lower = c["content"].lower()
        haystack = f"{title_lower} {content_lower}"
        kw_hits = sum(1 for t in tokens if t in haystack)
        content_hits = sum(1 for t in tokens if t in content_lower)
        title_hits = sum(1 for t in tokens if t in title_lower)
        # For Chinese sliding bigrams, cross-word pairs naturally miss; normalize against effective signal count
        effective_denom = max(1.0, min(float(len(tokens)), max(2.5, len(tokens) * 0.45)))
        # Keep content hits dominant over title-only hits so sibling chunks rank by body relevance
        capped_title_hits = min(title_hits * 0.35, effective_denom * 0.35)
        weighted_hits = content_hits * 1.15 + capped_title_hits
        kw_ratio = min(1.0, weighted_hits / effective_denom)
        exact_bonus = 0.25 if q_lower in haystack else 0.0
        bm25_score = min(0.98, max(0.15, c["bm25Raw"] * 4.0 + kw_ratio * 0.78 + exact_bonus))
        trgm_score = min(
            0.98,
            max(0.15, c["trgmRaw"] * 1.8 + kw_ratio * 0.68 + (0.18 if content_hits > 0 else (0.10 if kw_hits > 0 else 0.04))),
        )
        c["bm25Score"] = round(bm25_score, 2)
        c["kwHits"] = kw_hits
        c["trgmScore"] = round(trgm_score, 2)
        lex_list.append((cid, bm25_score * 0.58 + trgm_score * 0.42))

    lex_list.sort(key=lambda x: x[1], reverse=True)
    lex_rank_map = {cid: idx for idx, (cid, _) in enumerate(lex_list, start=1)}

    scored: list[dict[str, Any]] = []
    for cid, c in candidates.items():
        bm25_s = c["bm25Score"]
        if used_vector and cid in vec_sim_map:
            vec_s = round(max(0.15, min(0.99, vec_sim_map[cid])), 2)
            rrf = (1.0 / (60 + vec_rank_map[cid])) + (1.0 / (60 + lex_rank_map.get(cid, 60)))
            fused = min(0.99, round(vec_s * 0.58 + bm25_s * 0.30 + min(0.12, rrf * 4.0), 2))
        else:
            vec_s = c["trgmScore"]
            fused = min(0.98, round(bm25_s * 0.48 + vec_s * 0.52, 2))
            if c["kwHits"] == 0 and c["trgmRaw"] < 0.04 and c["bm25Raw"] == 0:
                fused = min(fused, 0.41)

        scored.append(
            {
                "chunkId": cid,
                "sourceId": c["sourceId"],
                "sourceTitle": c["sourceTitle"],
                "sourceType": c.get("sourceType", "knowledge"),
                "siteIds": c["siteIds"],
                "audience": c["audience"],
                "content": c["content"],
                "score": round(max(0.22, fused), 2),
                "bm25Score": bm25_s,
                "vectorScore": vec_s,
            }
        )

    scored.sort(key=lambda x: x["score"], reverse=True)
    top_candidates = scored[: max(top_k, 12)]

    # Optional Rerank pass
    engine_label = "pgvector+bm25" if used_vector else "bm25+trgm-fallback"
    reranked = await gateway.rerank(
        tenant_id=tenant_id,
        query=query,
        documents=[c["content"] for c in top_candidates],
        top_n=top_k,
        site_id=site_id,
    )
    if reranked:
        reordered: list[dict[str, Any]] = []
        for idx, rel in reranked:
            if 0 <= idx < len(top_candidates):
                item = dict(top_candidates[idx])
                item["score"] = round(max(0.25, min(0.99, rel)), 2)
                reordered.append(item)
        if reordered:
            return reordered[:top_k], f"{engine_label}+rerank"

    return top_candidates[:top_k], engine_label


async def find_duplicate_chunk(
    gateway: ProviderGateway,
    tenant_id: str,
    question_text: str,
) -> tuple[str | None, float]:
    hits, _ = await hybrid_search_chunks(
        gateway=gateway,
        tenant_id=tenant_id,
        query=question_text,
        top_k=1,
        include_published_faqs=False,
    )
    if not hits:
        return None, 0.0
    return hits[0]["chunkId"], float(hits[0]["score"])
