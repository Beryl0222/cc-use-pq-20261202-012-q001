import {
  type VariantCase, type VariantPublication, type VariantRevision,
  type VariantProofInput, type Decision, type Finding, type State,
  asId, asText, fail,
} from './model.js';
import { Store } from './store.js';
import { VariantEngine, parseVariantInput } from './variants.js';
import { summarize, type ReviewAction, type PublishAction } from './workflow.js';

type Clock = () => string;

function getCase(state: State, id: string): VariantCase {
  const found = state.variantCases.find(item => item.id === id);
  if (!found) {
    fail('UNKNOWN_VARIANT_CASE', '未找到变体校对记录 ' + id);
  }
  return found;
}

function checkVersion(caseRecord: VariantCase, version: number): void {
  if (!Number.isSafeInteger(version) || version !== caseRecord.revision.version) {
    fail('STALE_VERSION', '变体校对已经更新，请重新读取当前版本');
  }
}

function checkFingerprint(revision: VariantRevision, fingerprint: string): void {
  if (fingerprint !== revision.report.fingerprint) {
    fail('STALE_ANALYSIS', '复核所依据的变体报告已经变化');
  }
}

function findingById(revision: VariantRevision, id: string): Finding {
  const finding = revision.report.findings.find(item => item.id === id);
  if (!finding) {
    fail('UNKNOWN_FINDING', '变体报告中不存在该问题');
  }
  return finding;
}

function validateTimestamp(time: string): string {
  if (!Number.isFinite(Date.parse(time))) {
    fail('INVALID_TIME', '操作时间无效');
  }
  return new Date(time).toISOString();
}

/**
 * 多规格变体校对的办理流程：登记具名变体 -> 三语归属分析 -> 复核 -> 发布。
 * 与单文案 Workflow 共用 Store 的状态锁、原子写入、摘要校验和审计序号；
 * 变体验证存在争议或错配时发布被硬性阻止。
 */
export class VariantWorkflow {
  constructor(
    private readonly store: Store,
    private readonly engine: VariantEngine,
    private readonly clock: Clock = () => new Date().toISOString(),
  ) {}

  private now(): string {
    return validateTimestamp(this.clock());
  }

  private analyze(input: VariantProofInput, version: number, time: string): VariantRevision {
    return {
      version,
      input,
      report: this.engine.analyze(input),
      createdAt: time,
      decisions: [],
    };
  }

  create(id: string, input: unknown): VariantCase {
    const caseId = asId(id, '变体校对编号');
    const parsed = parseVariantInput(input);
    const time = this.now();
    return this.store.transact(state => {
      if (state.documents.some(doc => doc.id === caseId) ||
          state.variantCases.some(item => item.id === caseId)) {
        fail('DUPLICATE_DOCUMENT', '办理编号已存在: ' + caseId);
      }
      const caseRecord: VariantCase = {
        id: caseId,
        productId: parsed.productId,
        revision: this.analyze(parsed, 1, time),
        history: [],
        publications: [],
        status: 'editing',
        updatedAt: time,
      };
      state.variantCases.push(caseRecord);
      return {
        output: caseRecord,
        action: 'variant-create',
        documentId: caseId,
        version: 1,
        time,
      };
    });
  }

  get(id: string): VariantCase {
    return getCase(this.store.read(), id);
  }

  list(): VariantCase[] {
    return this.store.read().variantCases;
  }

  revise(id: string, version: number, input: unknown): VariantCase {
    const parsed = parseVariantInput(input);
    const time = this.now();
    return this.store.transact(state => {
      const caseRecord = getCase(state, id);
      checkVersion(caseRecord, version);
      if (parsed.productId !== caseRecord.productId) {
        fail('IMMUTABLE_DOCUMENT_IDENTITY', '变体校对所属商品不能修改');
      }
      const previous = caseRecord.revision;
      const next = this.analyze(parsed, version + 1, time);
      caseRecord.history.push(previous);
      caseRecord.revision = next;
      caseRecord.status = 'editing';
      caseRecord.updatedAt = time;
      return {
        output: caseRecord,
        action: 'variant-revise',
        documentId: id,
        version: next.version,
        time,
      };
    });
  }

  requestReview(id: string, version: number, fingerprint: string): VariantCase {
    const time = this.now();
    return this.store.transact(state => {
      const caseRecord = getCase(state, id);
      checkVersion(caseRecord, version);
      checkFingerprint(caseRecord.revision, fingerprint);
      if (caseRecord.status !== 'editing') {
        fail('INVALID_TRANSITION', '只有编辑中的变体校对可以进入复核');
      }
      caseRecord.status = 'review';
      caseRecord.updatedAt = time;
      return {
        output: caseRecord,
        action: 'variant-review',
        documentId: id,
        version,
        time,
      };
    });
  }

  acceptWarning(id: string, action: ReviewAction): VariantCase {
    const reviewer = asText(action.reviewer, '复核人', 100);
    const reason = asText(action.reason, '复核依据', 1000);
    const time = this.now();
    return this.store.transact(state => {
      const caseRecord = getCase(state, id);
      checkVersion(caseRecord, action.version);
      checkFingerprint(caseRecord.revision, action.fingerprint);
      if (caseRecord.status !== 'review') {
        fail('INVALID_TRANSITION', '当前变体校对未进入复核状态');
      }
      const finding = findingById(caseRecord.revision, action.findingId);
      if (finding.severity === 'blocking') {
        fail('BLOCKING_FINDING', '变体归属争议或错配必须修正文案后重新分析');
      }
      if (caseRecord.revision.decisions.some(item => item.findingId === finding.id)) {
        fail('DUPLICATE_DECISION', '此问题已经复核');
      }
      const decision: Decision = {
        findingId: finding.id,
        disposition: 'accepted',
        reviewer,
        reason,
        at: time,
      };
      caseRecord.revision.decisions.push(decision);
      caseRecord.updatedAt = time;
      return {
        output: caseRecord,
        action: 'variant-accept-warning',
        documentId: id,
        version: action.version,
        time,
      };
    });
  }

  publish(id: string, action: PublishAction): VariantPublication {
    const reviewer = asText(action.reviewer, '发布复核人', 100);
    const time = this.now();
    return this.store.transact(state => {
      const caseRecord = getCase(state, id);
      checkVersion(caseRecord, action.version);
      checkFingerprint(caseRecord.revision, action.fingerprint);
      if (caseRecord.status !== 'review') {
        fail('INVALID_TRANSITION', '只有复核中的变体校对可发布');
      }
      // 发布前用当前词表与目录重新核验，防止登记规则或词表变化后放行旧报告。
      const fresh = this.engine.analyze(caseRecord.revision.input);
      if (fresh.fingerprint !== caseRecord.revision.report.fingerprint) {
        fail('STALE_ANALYSIS', '术语或变体目录已变更，请建立并复核新版本');
      }
      if (!fresh.verified) {
        const openDisputes = fresh.disputes.length;
        fail('VARIANT_NOT_VERIFIED',
          `变体归属尚未明确（${openDisputes} 项争议/错配），变体验证明确无误之前不能发布`);
      }
      const summary = summarize(caseRecord.revision);
      if (!summary.ready) {
        fail('UNRESOLVED_FINDINGS', '仍有未解决或未接受的校对问题: ' +
          summary.resolutionRequired.join(', '));
      }
      const publication: VariantPublication = {
        caseId: id,
        version: action.version,
        productId: caseRecord.productId,
        languages: [...fresh.languages],
        texts: structuredClone(caseRecord.revision.input.texts),
        reportFingerprint: fresh.fingerprint,
        publishedAt: time,
        reviewer,
      };
      caseRecord.publications.push(publication);
      caseRecord.status = 'published';
      caseRecord.updatedAt = time;
      return {
        output: publication,
        action: 'variant-publish',
        documentId: id,
        version: action.version,
        time,
      };
    });
  }

  published(id: string, version?: number): VariantPublication {
    const caseRecord = this.get(id);
    const result = version === undefined
      ? caseRecord.publications.at(-1)
      : caseRecord.publications.find(publication => publication.version === version);
    if (!result) {
      fail('NOT_PUBLISHED', '所请求的变体校对版本尚未发布');
    }
    return result;
  }
}
