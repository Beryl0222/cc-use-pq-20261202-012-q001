export type Language = 'zh' | 'en' | 'es';

export const languages: readonly Language[] = ['zh', 'en', 'es'];

/** 变体属性维度：材料、筒长、适用人群，以及其他目录登记维度 */
export type VariantDimension = 'material' | 'shaft' | 'audience' | 'other';

export const variantDimensions: readonly VariantDimension[] = [
  'material', 'shaft', 'audience', 'other',
];

export interface Span {
  start: number;
  end: number;
}

export interface Token extends Span {
  surface: string;
  key: string;
  kind: 'word' | 'han' | 'number' | 'punctuation';
}

export interface Sentence extends Span {
  index: number;
  text: string;
  tokens: Token[];
}

export interface Phrase {
  text: string;
  language: Language;
}

export interface Concept {
  id: string;
  label: string;
  phrases: Phrase[];
  category: 'material' | 'product' | 'property' | 'packaging' | 'shipping';
  /** 多规格校对使用的属性维度；未标注时 material 类别按 material 处理 */
  dimension?: VariantDimension;
  required: boolean;
  incompatible: string[];
}

export interface Glossary {
  version: string;
  concepts: Concept[];
}

export interface CatalogEntry {
  id: string;
  title: string;
  requiredConcepts: string[];
  allowedConcepts: string[];
  quantities: ExpectedQuantity[];
  /** 同一商品的具名规格及属性/数量归属；缺省表示该商品只有单规格记录 */
  variants?: VariantCatalog;
}

export type QuantityKind = 'count' | 'length' | 'mass' | 'duration';

export interface ExpectedQuantity {
  slot: string;
  kind: QuantityKind;
  value: number;
}

/** 一个具名变体自身拥有的属性与数量（材料、筒长等只属于该规格） */
export interface VariantRule {
  id: string;
  name: string;
  concepts: string[];
  quantities: ExpectedQuantity[];
}

/**
 * 商品目录中的规格目录：
 * sharedConcepts / sharedQuantities 适用于所有规格；items 描述每个具名规格自己的属性和数量。
 */
export interface VariantCatalog {
  sharedConcepts: string[];
  sharedQuantities: ExpectedQuantity[];
  items: VariantRule[];
}

export interface Quantity extends Span {
  kind: QuantityKind;
  unit: string;
  value: number;
  normalized: number;
  text: string;
}

export interface Mention extends Span {
  concept: string;
  text: string;
  tokenStart: number;
  tokenEnd: number;
}

export interface TermAnalysis {
  matches: Mention[];
  ambiguities: TermAmbiguity[];
}

export interface TermAmbiguity extends Span {
  text: string;
  concepts: string[];
}

export interface SegmentAnalysis {
  sentences: Sentence[];
  mentions: Mention[];
  ambiguities: TermAmbiguity[];
  quantities: Quantity[];
}

export interface SegmentPair {
  source: number[];
  target: number[];
  similarity: number;
  cost: number;
}

export interface Alignment {
  pairs: SegmentPair[];
  score: number;
}

export type IssueCode =
  | 'missing-term'
  | 'unexpected-term'
  | 'ambiguous-term'
  | 'incompatible-term'
  | 'quantity-missing'
  | 'quantity-unexpected'
  | 'quantity-changed'
  | 'unaligned-source'
  | 'unaligned-target'
  | 'weak-alignment'
  | 'catalog-source-mismatch'
  | 'variant-attribution-dispute'
  | 'variant-attribute-mismatch'
  | 'variant-missing-description'
  | 'variant-unexpected-attribute'
  | 'variant-quantity-mismatch';

export interface Finding {
  id: string;
  code: IssueCode;
  severity: 'warning' | 'blocking';
  message: string;
  source: Span[];
  target: Span[];
  related: string[];
  /** 三语规格校对的证据区间：键为语言，区间相对于该语言正文 */
  languageSpans?: Partial<Record<Language, Span[]>>;
}

export interface Caption {
  productId: string;
  sourceLanguage: Language;
  sourceText: string;
  targetLanguage: Language;
  targetText: string;
}

export interface AnalysisReport {
  fingerprint: string;
  glossaryVersion: string;
  source: SegmentAnalysis;
  target: SegmentAnalysis;
  alignment: Alignment;
  findings: Finding[];
}

export interface Decision {
  findingId: string;
  disposition: 'accepted' | 'resolved';
  reviewer: string;
  reason: string;
  at: string;
}

export interface DraftRevision {
  version: number;
  caption: Caption;
  report: AnalysisReport;
  createdAt: string;
  decisions: Decision[];
}

export interface Publication {
  documentId: string;
  version: number;
  productId: string;
  language: Language;
  text: string;
  reportFingerprint: string;
  publishedAt: string;
  reviewer: string;
}

export type DocumentStatus = 'editing' | 'review' | 'published';

export interface CaptionDocument {
  id: string;
  revision: DraftRevision;
  history: DraftRevision[];
  status: DocumentStatus;
  publications: Publication[];
  updatedAt: string;
}

/* ------------------------------------------------------------------ */
/* 多规格变体校对                                                       */
/* ------------------------------------------------------------------ */

/** 一次校对中登记的具名变体（编号必须与商品目录中的规格一致） */
export interface VariantRegistration {
  id: string;
  name?: string;
}

/** 三语变体描述输入：zh 为原文，en/es 为译文，至少包含中文和一种译文 */
export interface VariantProofInput {
  productId: string;
  registrations: VariantRegistration[];
  texts: Partial<Record<Language, string>>;
}

export type VariantEvidenceScope = 'shared' | 'variant' | 'unattributed';

/** 一个变体属性词的定位与归属结果 */
export interface VariantAttributeEvidence extends Span {
  concept: string;
  dimension: VariantDimension;
  text: string;
  language: Language;
  /** 所在并列项序号（该语言枚举内从 0 开始）；不在任何并列项中为 null */
  itemIndex: number | null;
  scope: VariantEvidenceScope;
}

export interface VariantItemView {
  index: number;
  span: Span;
  text: string;
  /** 归属于本项的变体自身属性（材料、筒长等） */
  attributes: VariantAttributeEvidence[];
  /** 物理上落在本项内、但目录规定适用于所有规格的共享属性 */
  sharedAttributes: VariantAttributeEvidence[];
  productMentions: Mention[];
  quantities: Quantity[];
}

export interface VariantEnumerationView {
  sentenceIndex: number;
  span: Span;
  items: VariantItemView[];
  separators: Span[];
  /** 可作为多个并列项共同主体的商品词（作用范围覆盖全部项） */
  commonProduct: Mention[];
}

export interface VariantLanguageView {
  language: Language;
  text: string;
  enumerations: VariantEnumerationView[];
  /** 不在任何并列项中的维度属性，归属不能确定 */
  unattributed: VariantAttributeEvidence[];
  /** 与变体维度无关的其他术语（商品词、营销属性等正文） */
  contextMentions: Mention[];
  quantities: Quantity[];
}

/** 一种最优的“并列项 → 目录变体”双射解释 */
export interface VariantAssignmentCandidate {
  /** variantId -> 该语言并列项序号 */
  mapping: Record<string, number>;
  cost: number;
}

export interface VariantLanguageBinding {
  language: Language;
  /** 该语言全部并列项（跨枚举组按出现顺序扁平化编号） */
  itemCount: number;
  bestCost: number;
  candidates: VariantAssignmentCandidate[];
  /** 确定性首选解释（候选按目录变体顺序与项顺序生成） */
  canonical: Record<string, number | null>;
  ambiguous: boolean;
}

export interface VariantDimensionComparison {
  dimension: VariantDimension;
  /** 目录要求的概念编号（含共享属性） */
  expected: string[];
  /** 各语言按首选归属得到的概念编号 */
  conceptByLanguage: Partial<Record<Language, string[]>>;
  consistent: boolean;
  /** 存在多种合理解释，维度归属本身有争议 */
  disputed: boolean;
}

export interface VariantQuantityCheck {
  slot: string;
  owner: string | 'all';
  kind: QuantityKind;
  expected: number | null;
  byLanguage: Partial<Record<Language, { text: string; normalized: number; span: Span }[]>>;
  consistent: boolean;
}

export type VariantComparisonStatus = 'confirmed' | 'mismatch' | 'disputed' | 'missing';

export interface VariantComparison {
  variantId: string;
  name: string;
  /** 目录登记的该变体自身概念 */
  ownConcepts: string[];
  /** 自身 + 共享的全部预期概念 */
  expectedConcepts: string[];
  expectedByDimension: Partial<Record<VariantDimension, string[]>>;
  bindings: Partial<Record<Language, { itemIndex: number | null; ambiguous: boolean; cost: number }>>;
  dimensions: VariantDimensionComparison[];
  quantities: VariantQuantityCheck[];
  status: VariantComparisonStatus;
  affectedLanguages: Language[];
}

export interface VariantDispute {
  id: string;
  code: IssueCode;
  severity: Finding['severity'];
  message: string;
  language: Language;
  spans: Span[];
  /** 各语言证据摘录，供运营直接定位修正文案 */
  quotes: Partial<Record<Language, string[]>>;
  affectedVariants: string[];
  /** 支持的多种合理解释（人工修正依据） */
  interpretations: string[];
  related: string[];
}

export interface VariantReport {
  fingerprint: string;
  glossaryVersion: string;
  productId: string;
  /** 变体验证是否明确无误：无争议、无错配、三语归属一致 */
  verified: boolean;
  languages: Language[];
  registered: VariantRegistration[];
  sharedConcepts: string[];
  views: Partial<Record<Language, VariantLanguageView>>;
  bindings: Partial<Record<Language, VariantLanguageBinding>>;
  variants: VariantComparison[];
  disputes: VariantDispute[];
  findings: Finding[];
}

export interface VariantRevision {
  version: number;
  input: VariantProofInput;
  report: VariantReport;
  createdAt: string;
  decisions: Decision[];
}

export interface VariantPublication {
  caseId: string;
  version: number;
  productId: string;
  languages: Language[];
  texts: Partial<Record<Language, string>>;
  reportFingerprint: string;
  publishedAt: string;
  reviewer: string;
}

export interface VariantCase {
  id: string;
  productId: string;
  revision: VariantRevision;
  history: VariantRevision[];
  status: DocumentStatus;
  publications: VariantPublication[];
  updatedAt: string;
}

export interface State {
  schemaVersion: 1;
  sequence: number;
  documents: CaptionDocument[];
  variantCases: VariantCase[];
}

export interface AuditEntry {
  sequence: number;
  action: string;
  documentId: string;
  version: number;
  time: string;
}

export class DomainError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'DomainError';
  }
}

export function fail(code: string, message: string): never {
  throw new DomainError(code, message);
}

export function isLanguage(value: unknown): value is Language {
  return languages.includes(value as Language);
}

export function asRecord(value: unknown, context: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail('INVALID_INPUT', context + ' 必须是对象');
  }
  return value as Record<string, unknown>;
}

export function asText(value: unknown, context: string, max = 20000): string {
  if (typeof value !== 'string') {
    fail('INVALID_INPUT', context + ' 必须是文本');
  }
  if (!value.trim() || value.length > max || value.includes('\u0000')) {
    fail('INVALID_INPUT', context + ' 为空、过长或含无效字符');
  }
  return value;
}

export function asId(value: unknown, context: string): string {
  const id = asText(value, context, 100);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(id)) {
    fail('INVALID_INPUT', context + ' 包含不支持的字符');
  }
  return id;
}

export function asArray(value: unknown, context: string): unknown[] {
  if (!Array.isArray(value)) {
    fail('INVALID_INPUT', context + ' 必须是数组');
  }
  return value;
}

export function asBoolean(value: unknown, context: string): boolean {
  if (typeof value !== 'boolean') {
    fail('INVALID_INPUT', context + ' 必须是布尔值');
  }
  return value;
}

export function asPositive(value: unknown, context: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    fail('INVALID_INPUT', context + ' 必须是正有限数');
  }
  return value;
}

export function asLanguage(value: unknown, context: string): Language {
  if (!isLanguage(value)) {
    fail('INVALID_INPUT', context + ' 语言不受支持');
  }
  return value;
}

export function spanOf(value: Span): Span {
  return { start: value.start, end: value.end };
}

export function contains(outer: Span, inner: Span): boolean {
  return outer.start <= inner.start && inner.end <= outer.end;
}

export function overlaps(left: Span, right: Span): boolean {
  return left.start < right.end && right.start < left.end;
}

export function compareSpans(left: Span, right: Span): number {
  return left.start - right.start || left.end - right.end;
}

export function checkUnique<T>(items: T[], key: (item: T) => string, context: string): void {
  const seen = new Set<string>();
  for (const item of items) {
    const id = key(item);
    if (seen.has(id)) {
      fail('INVALID_INPUT', context + ' 重复: ' + id);
    }
    seen.add(id);
  }
}

export function flatUnique(values: string[]): string[] {
  return [...new Set(values)];
}
