import {
  type CaptionDocument, type AnalysisReport, type SegmentAnalysis,
  type Span, type Finding, type Quantity, type Publication,
  type VariantCase, type Language, type Decision,
  contains, compareSpans, fail,
} from './model.js';
import { excerpt } from './text.js';
import { summarize } from './workflow.js';

export interface Highlight extends Span {
  text: string;
  findingIds: string[];
  severity: Finding['severity'] | null;
}

export interface EvidenceView {
  sentenceIndex: number;
  sentence: string;
  start: number;
  end: number;
  highlights: Highlight[];
}

function splitHighlights(text: string, span: Span, findings: Finding[], side: 'source' | 'target'): Highlight[] {
  const points = new Set([span.start, span.end]);
  const ranges: { span: Span; id: string; severity: Finding['severity'] }[] = [];
  for (const finding of findings) {
    for (const evidence of finding[side]) {
      if (evidence.end <= span.start || evidence.start >= span.end) {
        continue;
      }
      const clipped = {
        start: Math.max(evidence.start, span.start),
        end: Math.min(evidence.end, span.end),
      };
      ranges.push({
        span: clipped,
        id: finding.id,
        severity: finding.severity,
      });
      points.add(clipped.start);
      points.add(clipped.end);
    }
  }
  const sorted = [...points].sort((a, b) => a - b);
  const result: Highlight[] = [];
  for (let i = 0; i + 1 < sorted.length; i++) {
    const piece = { start: sorted[i], end: sorted[i + 1] };
    const matching = ranges.filter(({ span }) => contains(span, piece));
    const severity = matching.some(item => item.severity === 'blocking')
      ? 'blocking'
      : matching.length > 0 ? 'warning' : null;
    result.push({
      ...piece,
      text: excerpt(text, piece),
      findingIds: [...new Set(matching.map(item => item.id))].sort(),
      severity,
    });
  }
  return result;
}

function evidenceRows(
  text: string, segments: SegmentAnalysis, indices: number[], findings: Finding[],
  side: 'source' | 'target',
): EvidenceView[] {
  return indices.map(index => {
    const sentence = segments.sentences[index];
    return {
      sentenceIndex: index,
      sentence: excerpt(text, sentence),
      start: sentence.start,
      end: sentence.end,
      highlights: splitHighlights(text, sentence, findings, side),
    };
  });
}

export interface ReviewPair {
  source: EvidenceView[];
  target: EvidenceView[];
  score: number;
  findingIds: string[];
}

function citedInGroup(spans: Span[], group: EvidenceView[]): boolean {
  return spans.some(span => group.some(row =>
    row.start < span.end && span.start < row.end));
}

function pairs(doc: CaptionDocument): ReviewPair[] {
  const { report, caption } = doc.revision;
  return report.alignment.pairs.map(pair => {
    const source = evidenceRows(caption.sourceText, report.source, pair.source, report.findings, 'source');
    const target = evidenceRows(caption.targetText, report.target, pair.target, report.findings, 'target');
    return {
      source,
      target,
      score: pair.similarity,
      findingIds: report.findings
        .filter(finding => citedInGroup(finding.source, source) || citedInGroup(finding.target, target))
        .map(finding => finding.id),
    };
  });
}

function evidenceText(text: string, spans: Span[]): string[] {
  return [...spans].sort(compareSpans).map(span => excerpt(text, span));
}

function findingDetail(doc: CaptionDocument, finding: Finding) {
  const { caption, decisions } = doc.revision;
  return {
    ...finding,
    sourceQuotes: evidenceText(caption.sourceText, finding.source),
    targetQuotes: evidenceText(caption.targetText, finding.target),
    decision: decisions.find(item => item.findingId === finding.id) ?? null,
  };
}

function quantityRows(report: AnalysisReport): {
  source: Quantity[];
  target: Quantity[];
} {
  return {
    source: report.source.quantities,
    target: report.target.quantities,
  };
}

export function reviewView(doc: CaptionDocument) {
  return {
    documentId: doc.id,
    version: doc.revision.version,
    status: doc.status,
    fingerprint: doc.revision.report.fingerprint,
    glossaryVersion: doc.revision.report.glossaryVersion,
    pairs: pairs(doc),
    findings: doc.revision.report.findings.map(finding => findingDetail(doc, finding)),
    quantities: quantityRows(doc.revision.report),
    summary: summarize(doc.revision),
  };
}

export type ReviewFilter = {
  code?: string;
  unresolvedOnly?: boolean;
  severity?: Finding['severity'];
};

export function filterFindings(doc: CaptionDocument, filter: ReviewFilter) {
  const view = reviewView(doc);
  return view.findings.filter(finding =>
    (!filter.code || filter.code === finding.code)
    && (!filter.severity || filter.severity === finding.severity)
    && (!filter.unresolvedOnly || finding.decision === null));
}

function languageQuotes(
  texts: Partial<Record<Language, string>>,
  spansByLanguage?: Partial<Record<Language, Span[]>>,
): Partial<Record<Language, string[]>> {
  const result: Partial<Record<Language, string[]>> = {};
  if (!spansByLanguage) {
    return result;
  }
  for (const language of Object.keys(spansByLanguage) as Language[]) {
    const text = texts[language];
    const spans = spansByLanguage[language];
    if (!text || !spans) {
      continue;
    }
    result[language] = [...spans]
      .sort(compareSpans)
      .map(span => excerpt(text, span));
  }
  return result;
}

export interface VariantFindingView extends Finding {
  languageQuotes: Partial<Record<Language, string[]>>;
  decision: Decision | null;
}

export function variantReviewView(caseRecord: VariantCase): {
  caseId: string;
  productId: string;
  version: number;
  status: CaptionDocument['status'];
  fingerprint: string;
  glossaryVersion: string;
  verified: boolean;
  languages: Language[];
  registered: VariantCase['revision']['report']['registered'];
  sharedConcepts: string[];
  views: VariantCase['revision']['report']['views'];
  bindings: VariantCase['revision']['report']['bindings'];
  variants: VariantCase['revision']['report']['variants'];
  disputes: VariantCase['revision']['report']['disputes'];
  findings: VariantFindingView[];
  summary: ReturnType<typeof summarize>;
} {
  const { report } = caseRecord.revision;
  return {
    caseId: caseRecord.id,
    productId: caseRecord.productId,
    version: caseRecord.revision.version,
    status: caseRecord.status,
    fingerprint: report.fingerprint,
    glossaryVersion: report.glossaryVersion,
    verified: report.verified,
    languages: report.languages,
    registered: report.registered,
    sharedConcepts: report.sharedConcepts,
    views: report.views,
    bindings: report.bindings,
    variants: report.variants,
    disputes: report.disputes,
    findings: report.findings.map(finding => ({
      ...finding,
      languageQuotes: languageQuotes(caseRecord.revision.input.texts, finding.languageSpans),
      decision: caseRecord.revision.decisions.find(d => d.findingId === finding.id) ?? null,
    })),
    summary: summarize(caseRecord.revision),
  };
}

export interface ProductSummary {
  productId: string;
  documents: number;
  drafts: number;
  inReview: number;
  published: number;
  blocking: number;
  unreviewedWarnings: number;
}

export function inventory(documents: CaptionDocument[], variantCases: VariantCase[] = []): ProductSummary[] {
  const result = new Map<string, ProductSummary>();
  const ensure = (productId: string): ProductSummary => {
    let total = result.get(productId);
    if (!total) {
      total = {
        productId,
        documents: 0,
        drafts: 0,
        inReview: 0,
        published: 0,
        blocking: 0,
        unreviewedWarnings: 0,
      };
      result.set(productId, total);
    }
    return total;
  };
  const countRevision = (
    productId: string,
    status: CaptionDocument['status'],
    revision: CaptionDocument['revision'] | VariantCase['revision'],
  ): void => {
    const total = ensure(productId);
    total.documents++;
    if (status === 'editing') {
      total.drafts++;
    } else if (status === 'review') {
      total.inReview++;
    } else {
      total.published++;
    }
    const unresolved = new Set(summarize(revision).resolutionRequired);
    for (const finding of revision.report.findings) {
      if (!unresolved.has(finding.id)) {
        continue;
      }
      if (finding.severity === 'blocking') {
        total.blocking++;
      } else {
        total.unreviewedWarnings++;
      }
    }
  };
  for (const doc of documents) {
    countRevision(doc.revision.caption.productId, doc.status, doc.revision);
  }
  for (const caseRecord of variantCases) {
    countRevision(caseRecord.productId, caseRecord.status, caseRecord.revision);
  }
  return [...result.values()].sort((a, b) => a.productId.localeCompare(b.productId));
}

export interface ExportRow {
  productId: string;
  language: string;
  documentId: string;
  version: number;
  text: string;
  publishedAt: string;
}

export function publicationIndex(
  documents: CaptionDocument[],
  productId?: string,
  variantCases: VariantCase[] = [],
): ExportRow[] {
  const latest: Publication[] = documents.flatMap(doc => {
    const previous = doc.publications.at(-1);
    return previous && (!productId || previous.productId === productId) ? [previous] : [];
  });
  const rows: ExportRow[] = latest.map(publication => ({
    productId: publication.productId,
    language: publication.language,
    documentId: publication.documentId,
    version: publication.version,
    text: publication.text,
    publishedAt: publication.publishedAt,
  }));
  for (const caseRecord of variantCases) {
    const publication = caseRecord.publications.at(-1);
    if (!publication || (productId && publication.productId !== productId)) {
      continue;
    }
    for (const language of publication.languages) {
      const text = publication.texts[language];
      if (!text) {
        continue;
      }
      rows.push({
        productId: publication.productId,
        language,
        documentId: publication.caseId,
        version: publication.version,
        text,
        publishedAt: publication.publishedAt,
      });
    }
  }
  return rows.sort((a, b) => a.productId.localeCompare(b.productId)
    || a.language.localeCompare(b.language) || a.documentId.localeCompare(b.documentId));
}

function csvCell(value: string | number): string {
  const text = String(value);
  return '"' + text.replace(/"/g, '""') + '"';
}

export function exportPublications(rows: ExportRow[]): string {
  const keys: (keyof ExportRow)[] = [
    'productId', 'language', 'documentId', 'version', 'text', 'publishedAt',
  ];
  const content = [keys.join(',')];
  for (const row of rows) {
    if (!row.documentId || !row.text) {
      fail('INVALID_PUBLICATION', '发布记录缺少文案或编号');
    }
    content.push(keys.map(key => csvCell(row[key])).join(','));
  }
  return content.join('\r\n') + '\r\n';
}
