import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Analyzer } from '../src/analyzer.js';
import { parseCaption, parseGlossary, parseCatalog } from '../src/glossary.js';
import { Store } from '../src/store.js';
import { Workflow } from '../src/workflow.js';
import { VariantEngine, parseVariantInput } from '../src/variants.js';
import { VariantWorkflow } from '../src/variant-workflow.js';
import { variantReviewView, inventory, publicationIndex, exportPublications } from '../src/review-view.js';
import { run } from '../src/cli.js';
import type { VariantReport, VariantPublication } from '../src/model.js';

function sampleJson(name: string): any {
  return JSON.parse(readFileSync('samples/' + name + '.json', 'utf8'));
}

const glossary = parseGlossary(sampleJson('glossary'));
const catalog = parseCatalog(sampleJson('catalog'), glossary);
const engine = new VariantEngine(glossary, catalog);
const analyzer = new Analyzer(glossary, catalog);
const goodCaption = parseCaption(sampleJson('correct'));
const time = '2026-12-05T10:00:00.000Z';

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'market-lingo-variant-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = new Store(join(directory, 'state.json'));
  const variants = new VariantWorkflow(store, engine, () => time);
  const captions = new Workflow(store, analyzer, () => time);
  return { directory, store, variants, captions, statePath: store.path };
}

function publishCaption(workflow: Workflow, id: string, caption = goodCaption) {
  const document = workflow.create(id, caption);
  const { version, report } = document.revision;
  workflow.requestReview(id, version, report.fingerprint);
  for (const finding of report.findings) {
    assert.equal(finding.severity, 'warning');
    workflow.acceptWarning(id, {
      version, fingerprint: report.fingerprint, findingId: finding.id,
      reason: '测试确认', reviewer: '测试复核人',
    });
  }
  return workflow.publish(id, { version, fingerprint: report.fingerprint, reviewer: '测试复核人' });
}

test('变体案件落盘、写审计并可跨进程恢复', t => {
  const { store, variants, statePath } = setup(t);
  const document = variants.create('v1', sampleJson('variant-reorder'));
  assert.equal(document.revision.version, 1);
  assert.equal(document.status, 'editing');
  assert.equal(document.productId, 'sport-sock-variants');
  assert.deepEqual(document.history, []);

  const restored = new VariantWorkflow(new Store(statePath), engine, () => time);
  assert.deepEqual(restored.get('v1'), document);
  assert.equal(store.read().sequence, 1);
  assert.equal(store.audit()[0].action, 'variant-create');
  assert.equal(store.audit()[0].documentId, 'v1');
});

test('正确的三语换序稿进入复核并发布，发布记录重启后可查阅', t => {
  const { variants, statePath } = setup(t);
  const document = variants.create('good', sampleJson('variant-reorder'));
  assert.equal(document.revision.report.verified, true);
  const fingerprint = document.revision.report.fingerprint;
  const review = variants.requestReview('good', 1, fingerprint);
  assert.equal(review.status, 'review');

  const publication = variants.publish('good', {
    version: 1, fingerprint, reviewer: '变体复核人',
  });
  assert.equal(publication.caseId, 'good');
  assert.deepEqual(publication.languages, ['zh', 'en', 'es']);
  assert.equal(publication.texts.zh, '全棉短筒及羊毛中筒成人款');
  assert.equal(publication.reportFingerprint, fingerprint);

  const restored = new VariantWorkflow(new Store(statePath), engine);
  assert.deepEqual(restored.published('good'), publication);
  assert.equal(restored.get('good').status, 'published');
  const view = variantReviewView(restored.get('good'));
  assert.equal(view.verified, true);
  assert.equal(view.summary.ready, true);
  assert.equal(view.findings.length, 0);
});

test('材料交换的争议稿不能进入发布，发布动作抛出 VARIANT_NOT_VERIFIED', t => {
  const { variants } = setup(t);
  const document = variants.create('swap', sampleJson('variant-swap'));
  assert.equal(document.revision.report.verified, false);
  const fingerprint = document.revision.report.fingerprint;
  variants.requestReview('swap', 1, fingerprint);
  assert.throws(
    () => variants.publish('swap', { version: 1, fingerprint, reviewer: '复核人' }),
    (error: unknown) => (error as { code?: string }).code === 'VARIANT_NOT_VERIFIED',
  );
  assert.equal(variants.get('swap').status, 'review');
  assert.throws(() => variants.published('swap'), /尚未发布/);

  // 阻断问题不能通过 accept-warning 绕过
  const blocking = document.revision.report.findings[0];
  assert.equal(blocking.severity, 'blocking');
  assert.throws(() => variants.acceptWarning('swap', {
    version: 1, fingerprint, findingId: blocking.id, reviewer: '复核人', reason: '试图接受',
  }), /必须修正文案/);
});

test('组合输入中一处归属不明时阻断；修正中文后新版本可发布并保留旧争议', t => {
  const { variants } = setup(t);
  const ambiguousInput = parseVariantInput(sampleJson('variant-ambiguous'));
  const first = variants.create('amb', ambiguousInput);
  assert.equal(first.revision.report.verified, false);
  variants.requestReview('amb', 1, first.revision.report.fingerprint);

  const fixed: typeof ambiguousInput = {
    ...ambiguousInput,
    texts: { ...ambiguousInput.texts, zh: '全棉短筒及羊毛中筒成人款' },
  };
  const revised = variants.revise('amb', 1, fixed);
  assert.equal(revised.revision.version, 2);
  assert.equal(revised.status, 'editing');
  assert.equal(revised.history.length, 1);
  assert.equal(revised.history[0].version, 1);
  assert.equal(revised.history[0].report.verified, false);
  assert.ok(revised.history[0].report.disputes.some(d => d.language === 'zh'));
  assert.equal(revised.revision.report.verified, true);

  const fingerprint = revised.revision.report.fingerprint;
  variants.requestReview('amb', 2, fingerprint);
  const publication = variants.publish('amb', { version: 2, fingerprint, reviewer: '复核人' });
  assert.equal(publication.version, 2);
  assert.equal(variants.published('amb').version, 2);
  assert.throws(() => variants.published('amb', 1), /尚未发布/);
});

test('同一状态中旧的单规格发布记录与新变体记录都能查阅，库存和导出合并', t => {
  const { captions, variants, statePath } = setup(t);
  const captionPublication = publishCaption(captions, 'single-sock');

  const good = variants.create('variant-good', sampleJson('variant-reorder'));
  const fp = good.revision.report.fingerprint;
  variants.requestReview('variant-good', 1, fp);
  const variantPublication = variants.publish('variant-good', {
    version: 1, fingerprint: fp, reviewer: '复核人',
  });

  const restoredCaptions = new Workflow(new Store(statePath), analyzer);
  const restoredVariants = new VariantWorkflow(new Store(statePath), engine);
  assert.deepEqual(restoredCaptions.published('single-sock'), captionPublication);
  assert.deepEqual(restoredVariants.published('variant-good'), variantPublication);
  // 旧单规格记录的正文仍是原发布译文，未被变体流程改动
  assert.equal(restoredCaptions.published('single-sock').text, goodCaption.targetText);

  const rows = publicationIndex(
    restoredCaptions.list(), undefined, restoredVariants.list());
  assert.ok(rows.some(row => row.documentId === 'single-sock' && row.language === 'en'));
  for (const language of ['zh', 'en', 'es'] as const) {
    assert.ok(rows.some(row => row.documentId === 'variant-good' && row.language === language),
      '导出应包含变体发布的 ' + language + ' 文案');
  }
  const csv = exportPublications(rows);
  assert.ok(csv.includes('全棉短筒及羊毛中筒成人款'));

  const summary = inventory(restoredCaptions.list(), restoredVariants.list());
  const sockRow = summary.find(row => row.productId === 'sock-winter')!;
  const variantRow = summary.find(row => row.productId === 'sport-sock-variants')!;
  assert.equal(sockRow.documents, 1);
  assert.equal(sockRow.published, 1);
  assert.equal(variantRow.documents, 1);
  assert.equal(variantRow.published, 1);
});

test('CLI variant-analyze 与 variant-create/review/publish 全链路可用', t => {
  const directory = mkdtempSync(join(tmpdir(), 'market-lingo-variant-cli-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const statePath = join(directory, 'cli-state.json');

  const analyzed = run([
    'variant-analyze', '--input', 'samples/variant-swap.json', '--corpus', 'samples',
  ]) as VariantReport;
  assert.equal(analyzed.verified, false);
  assert.ok(analyzed.findings.some(f => f.code === 'variant-attribution-dispute'));

  const created = run([
    'variant-create', '--id', 'cli-v', '--input', 'samples/variant-reorder.json',
    '--corpus', 'samples', '--state', statePath,
  ]) as variantReviewViewReturn;
  assert.equal(created.caseId, 'cli-v');
  assert.equal(created.verified, true);
  const fingerprint = created.fingerprint;

  run([
    'variant-review', '--id', 'cli-v', '--version', '1', '--fingerprint', fingerprint,
    '--corpus', 'samples', '--state', statePath,
  ]);
  const published = run([
    'variant-publish', '--id', 'cli-v', '--version', '1', '--fingerprint', fingerprint,
    '--reviewer', 'CLI 复核', '--corpus', 'samples', '--state', statePath,
  ]) as VariantPublication;
  assert.equal(published.caseId, 'cli-v');
  assert.equal(published.reviewer, 'CLI 复核');

  const shown = run([
    'variant-published', '--id', 'cli-v', '--corpus', 'samples', '--state', statePath,
  ]) as VariantPublication;
  assert.equal(shown.version, 1);
  assert.equal(shown.texts.en, 'Adult wool crew and cotton ankle socks');

  const inventoryOutput = run([
    'inventory', '--corpus', 'samples', '--state', statePath,
  ]) as Array<{ productId: string; published: number }>;
  assert.ok(inventoryOutput.some(row => row.productId === 'sport-sock-variants' && row.published === 1));
});

interface variantReviewViewReturn {
  caseId: string;
  version: number;
  status: string;
  fingerprint: string;
  verified: boolean;
}
