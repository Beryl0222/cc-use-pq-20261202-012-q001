import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { Analyzer } from './analyzer.js';
import { parseCaption, parseCatalog, parseGlossary } from './glossary.js';
import { DomainError, asRecord, asText, fail } from './model.js';
import { Store } from './store.js';
import { Workflow } from './workflow.js';
import { VariantEngine, parseVariantInput } from './variants.js';
import { VariantWorkflow } from './variant-workflow.js';
import { reviewView, inventory, publicationIndex, exportPublications, variantReviewView } from './review-view.js';

function read(path: string): unknown {
  return JSON.parse(readFileSync(resolve(path), 'utf8'));
}

interface Corpus {
  glossary: ReturnType<typeof parseGlossary>;
  catalog: ReturnType<typeof parseCatalog>;
  analyzer: Analyzer;
  variantEngine: VariantEngine;
}

function loadCorpus(directory: string): Corpus {
  const glossary = parseGlossary(read(join(directory, 'glossary.json')));
  const catalog = parseCatalog(read(join(directory, 'catalog.json')), glossary);
  return {
    glossary,
    catalog,
    analyzer: new Analyzer(glossary, catalog),
    variantEngine: new VariantEngine(glossary, catalog),
  };
}

function loadAnalyzer(directory: string): Analyzer {
  return loadCorpus(directory).analyzer;
}

interface Arguments {
  command: string;
  options: Map<string, string>;
}

function parseArgs(raw: string[]): Arguments {
  const [command = 'help', ...others] = raw;
  const options = new Map<string, string>();
  for (let i = 0; i < others.length; i += 2) {
    const name = others[i];
    const value = others[i + 1];
    if (!name.startsWith('--') || value === undefined || value.startsWith('--') ||
        options.has(name.slice(2))) {
      fail('INVALID_ARGUMENT', '参数需用 --名称 值 格式且不可重复');
    }
    options.set(name.slice(2), value);
  }
  return { command, options };
}

function take(args: Arguments, name: string, fallback?: string): string {
  const value = args.options.get(name) ?? fallback;
  if (value === undefined) {
    fail('INVALID_ARGUMENT', '缺少参数 --' + name);
  }
  args.options.delete(name);
  return value;
}

function numberArg(args: Arguments, name: string): number {
  const value = take(args, name);
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1) {
    fail('INVALID_ARGUMENT', '--' + name + ' 必须是正整数');
  }
  return number;
}

function checked<T>(args: Arguments, operation: () => T): T {
  if (args.options.size) {
    fail('INVALID_ARGUMENT', '未知参数: ' + [...args.options.keys()].join(', '));
  }
  return operation();
}

function help(): string {
  return [
    'market-lingo 多语种商品文案校对',
    '通用参数: --corpus samples --state work/state.json',
    'analyze --input 样例或文案 JSON',
    'create --id 编号 --input 文案 JSON',
    'show --id 编号',
    'revise --id 编号 --version 当前版本 --input 文案 JSON',
    'review --id 编号 --version 当前版本 --fingerprint 报告指纹',
    'accept-warning --id 编号 --version 当前版本 --fingerprint 报告指纹 --finding 问题编号 --reviewer 姓名 --reason 理由',
    'publish --id 编号 --version 当前版本 --fingerprint 报告指纹 --reviewer 姓名',
    'published --id 编号 [--version 历史版本]',
    'compare --id 编号 --from 旧版本 --to 新版本',
    'variant-analyze --input 三语变体 JSON',
    'variant-create --id 编号 --input 三语变体 JSON',
    'variant-show --id 编号',
    'variant-revise --id 编号 --version 当前版本 --input 三语变体 JSON',
    'variant-review --id 编号 --version 当前版本 --fingerprint 报告指纹',
    'variant-accept-warning --id 编号 --version 当前版本 --fingerprint 报告指纹 --finding 问题编号 --reviewer 姓名 --reason 理由',
    'variant-publish --id 编号 --version 当前版本 --fingerprint 报告指纹 --reviewer 姓名',
    'variant-published --id 编号 [--version 历史版本]',
    'audit [--id 编号]',
    'inventory',
    'export [--product 商品编号] [--format json|csv]',
    'recover-lock',
    'demo',
  ].join('\n');
}

function demo(corpus: string): object {
  const root = mkdtempSync(join(tmpdir(), 'market-lingo-'));
  try {
    const bundle = loadCorpus(corpus);
    const analyzer = bundle.analyzer;
    const statePath = join(root, 'state.json');
    const store = new Store(statePath);
    const service = new Workflow(store, analyzer);
    const variantService = new VariantWorkflow(new Store(statePath), bundle.variantEngine);
    const broken = parseCaption(read(join(corpus, 'incorrect.json')));
    const corrected = parseCaption(read(join(corpus, 'correct.json')));
    const created = service.create('sample', broken);
    const bad = created.revision.report.findings;
    assert.ok(bad.some(finding => finding.code === 'quantity-changed'));
    assert.ok(bad.some(finding => finding.code === 'missing-term'));
    service.requestReview('sample', 1, created.revision.report.fingerprint);
    assert.throws(
      () => service.publish('sample', {
        version: 1,
        fingerprint: created.revision.report.fingerprint,
        reviewer: '示例复核人',
      }),
      (error: unknown) => error instanceof DomainError && error.code === 'UNRESOLVED_FINDINGS',
    );
    const current = service.revise('sample', 1, corrected);
    const fingerprint = current.revision.report.fingerprint;
    service.requestReview('sample', 2, fingerprint);
    for (const finding of current.revision.report.findings) {
      assert.equal(finding.severity, 'warning');
      service.acceptWarning('sample', {
        version: 2,
        fingerprint,
        findingId: finding.id,
        reviewer: '示例复核人',
        reason: '已核对译文与商品语义',
      });
    }
    const publication = service.publish('sample', {
      version: 2,
      fingerprint,
      reviewer: '示例复核人',
    });
    const restored = new Workflow(new Store(statePath), analyzer);
    assert.deepEqual(restored.published('sample'), publication);
    assert.equal(restored.get('sample').history[0].caption.targetText, broken.targetText);
    assert.equal(restored.get('sample').status, 'published');
    const comparison = restored.compare('sample', 1, 2);
    assert.ok(comparison.removed.some(finding => finding.code === 'quantity-changed'));
    const csv = exportPublications(publicationIndex(restored.list()));
    assert.ok(csv.includes(corrected.targetText));
    const restoredInventory = inventory(restored.list());

    // ---- 多规格变体：跨语种换序 + 共享修饰移位，正确稿可发布 ----
    const reorder = parseVariantInput(read(join(corpus, 'variant-reorder.json')));
    const variantGood = variantService.create('variant-good', reorder);
    assert.equal(variantGood.revision.report.verified, true);
    assert.equal(variantGood.revision.report.findings.length, 0);
    const goodFp = variantGood.revision.report.fingerprint;
    variantService.requestReview('variant-good', 1, goodFp);
    const variantPublication = variantService.publish('variant-good', {
      version: 1, fingerprint: goodFp, reviewer: '示例复核人',
    });

    // ---- 同词但材料归属交换：所有词都在，仍必须阻断 ----
    const swapped = parseVariantInput(read(join(corpus, 'variant-swap.json')));
    const swapCase = variantService.create('variant-swap', swapped);
    assert.equal(swapCase.revision.report.verified, false);
    assert.ok(swapCase.revision.report.findings.some(
      finding => finding.code === 'variant-attribution-dispute' && finding.severity === 'blocking'));
    variantService.requestReview('variant-swap', 1, swapCase.revision.report.fingerprint);
    assert.throws(
      () => variantService.publish('variant-swap', {
        version: 1,
        fingerprint: swapCase.revision.report.fingerprint,
        reviewer: '示例复核人',
      }),
      (error: unknown) => error instanceof DomainError && error.code === 'VARIANT_NOT_VERIFIED',
    );

    // ---- 组合输入：一处局部归属仍未明确，修正中文后才能发布 ----
    const ambiguous = parseVariantInput(read(join(corpus, 'variant-ambiguous.json')));
    const ambiguousCase = variantService.create('variant-amb', ambiguous);
    assert.equal(ambiguousCase.revision.report.verified, false);
    assert.ok(ambiguousCase.revision.report.disputes.some(dispute =>
      dispute.language === 'zh' && dispute.affectedVariants.includes('wool-crew')));
    const fixedAmbiguous: typeof ambiguous = {
      ...ambiguous,
      texts: { ...ambiguous.texts, zh: '全棉短筒及羊毛中筒成人款' },
    };
    const ambiguousRevised = variantService.revise('variant-amb', 1, fixedAmbiguous);
    assert.equal(ambiguousRevised.revision.report.verified, true);
    const ambFp = ambiguousRevised.revision.report.fingerprint;
    variantService.requestReview('variant-amb', 2, ambFp);
    const ambiguousPublication = variantService.publish('variant-amb', {
      version: 2, fingerprint: ambFp, reviewer: '示例复核人',
    });

    // ---- 重启后：新变体记录与先前发布的单规格记录都能正常查阅 ----
    const restoredVariant = new VariantWorkflow(new Store(statePath), bundle.variantEngine);
    assert.deepEqual(restoredVariant.published('variant-good'), variantPublication);
    assert.equal(restoredVariant.published('variant-amb').version, 2);
    assert.throws(() => restoredVariant.published('variant-swap'), /尚未发布/);
    assert.deepEqual(restored.published('sample'), publication);
    const combinedInventory = inventory(restored.list(), restoredVariant.list());
    const variantInventoryRow = combinedInventory.find(row => row.productId === 'sport-sock-variants');
    assert.ok(variantInventoryRow && variantInventoryRow.published >= 2);

    return {
      blockedBeforeCorrection: bad.map(item => item.code),
      published: publication,
      historicalVersion: comparison.before.version,
      removedFindings: comparison.removed.map(item => item.code),
      export: csv,
      restoredInventory,
      variant: {
        goodPublished: variantPublication,
        swapBlockedCodes: swapCase.revision.report.findings.map(item => item.code),
        swapDisputeAffected: swapCase.revision.report.disputes.flatMap(d => d.affectedVariants),
        ambiguousDisputeLanguages: ambiguousCase.revision.report.disputes.map(d => d.language),
        ambiguousFixedPublished: ambiguousPublication,
        combinedInventory,
      },
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function run(raw: string[]): unknown {
  const args = parseArgs(raw);
  if (args.command === 'help') {
    return checked(args, help);
  }
  const corpus = take(args, 'corpus', 'samples');
  const state = take(args, 'state', 'work/state.json');
  if (args.command === 'demo') {
    return checked(args, () => demo(corpus));
  }
  const corpusBundle = loadCorpus(corpus);
  const analyzer = corpusBundle.analyzer;
  if (args.command === 'analyze') {
    const input = take(args, 'input');
    return checked(args, () => analyzer.analyze(parseCaption(read(input))));
  }
  if (args.command === 'variant-analyze') {
    const input = take(args, 'input');
    return checked(args, () =>
      corpusBundle.variantEngine.analyze(parseVariantInput(read(input))));
  }
  const store = new Store(state);
  const workflow = new Workflow(store, analyzer);
  const variantWorkflow = new VariantWorkflow(store, corpusBundle.variantEngine);
  switch (args.command) {
    case 'create': {
      const id = take(args, 'id');
      const input = take(args, 'input');
      return checked(args, () => reviewView(workflow.create(id, read(input))));
    }
    case 'show': {
      const id = take(args, 'id');
      return checked(args, () => reviewView(workflow.get(id)));
    }
    case 'revise': {
      const id = take(args, 'id');
      const version = numberArg(args, 'version');
      const input = take(args, 'input');
      return checked(args, () => reviewView(workflow.revise(id, version, read(input))));
    }
    case 'review': {
      const id = take(args, 'id');
      const version = numberArg(args, 'version');
      const fingerprint = take(args, 'fingerprint');
      return checked(args, () => reviewView(workflow.requestReview(id, version, fingerprint)));
    }
    case 'accept-warning': {
      const id = take(args, 'id');
      const version = numberArg(args, 'version');
      const fingerprint = take(args, 'fingerprint');
      const findingId = take(args, 'finding');
      const reviewer = take(args, 'reviewer');
      const reason = take(args, 'reason');
      return checked(args, () => reviewView(workflow.acceptWarning(id, {
        version, fingerprint, findingId, reviewer, reason,
      })));
    }
    case 'publish': {
      const id = take(args, 'id');
      const version = numberArg(args, 'version');
      const fingerprint = take(args, 'fingerprint');
      const reviewer = take(args, 'reviewer');
      return checked(args, () => workflow.publish(id, { version, fingerprint, reviewer }));
    }
    case 'published': {
      const id = take(args, 'id');
      const version = args.options.has('version') ? numberArg(args, 'version') : undefined;
      return checked(args, () => workflow.published(id, version));
    }
    case 'variant-create': {
      const id = take(args, 'id');
      const input = take(args, 'input');
      return checked(args, () =>
        variantReviewView(variantWorkflow.create(id, read(input))));
    }
    case 'variant-show': {
      const id = take(args, 'id');
      return checked(args, () => variantReviewView(variantWorkflow.get(id)));
    }
    case 'variant-revise': {
      const id = take(args, 'id');
      const version = numberArg(args, 'version');
      const input = take(args, 'input');
      return checked(args, () =>
        variantReviewView(variantWorkflow.revise(id, version, read(input))));
    }
    case 'variant-review': {
      const id = take(args, 'id');
      const version = numberArg(args, 'version');
      const fingerprint = take(args, 'fingerprint');
      return checked(args, () =>
        variantReviewView(variantWorkflow.requestReview(id, version, fingerprint)));
    }
    case 'variant-accept-warning': {
      const id = take(args, 'id');
      const version = numberArg(args, 'version');
      const fingerprint = take(args, 'fingerprint');
      const findingId = take(args, 'finding');
      const reviewer = take(args, 'reviewer');
      const reason = take(args, 'reason');
      return checked(args, () => variantReviewView(variantWorkflow.acceptWarning(id, {
        version, fingerprint, findingId, reviewer, reason,
      })));
    }
    case 'variant-publish': {
      const id = take(args, 'id');
      const version = numberArg(args, 'version');
      const fingerprint = take(args, 'fingerprint');
      const reviewer = take(args, 'reviewer');
      return checked(args, () =>
        variantWorkflow.publish(id, { version, fingerprint, reviewer }));
    }
    case 'variant-published': {
      const id = take(args, 'id');
      const version = args.options.has('version') ? numberArg(args, 'version') : undefined;
      return checked(args, () => variantWorkflow.published(id, version));
    }
    case 'compare': {
      const id = take(args, 'id');
      const before = numberArg(args, 'from');
      const after = numberArg(args, 'to');
      return checked(args, () => workflow.compare(id, before, after));
    }
    case 'audit': {
      const id = take(args, 'id', '');
      return checked(args, () => store.audit(id || undefined));
    }
    case 'inventory':
      return checked(args, () => inventory(workflow.list(), variantWorkflow.list()));
    case 'export': {
      const product = take(args, 'product', '');
      const format = take(args, 'format', 'json');
      return checked(args, () => {
        const rows = publicationIndex(
          workflow.list(), product || undefined, variantWorkflow.list());
        if (format === 'json') {
          return rows;
        }
        if (format === 'csv') {
          return exportPublications(rows);
        }
        fail('INVALID_ARGUMENT', '导出格式必须为 JSON 或 CSV');
      });
    }
    case 'recover-lock':
      return checked(args, () => ({ recovered: store.recoverLock() }));
    default:
      fail('INVALID_COMMAND', '未知命令: ' + args.command);
  }
}

// 仅在作为脚本直接运行时执行命令行入口；被测试或其他模块 import 时只导出 run。
const invokedDirectly = process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (invokedDirectly) {
  try {
    const output = run(process.argv.slice(2));
    console.log(typeof output === 'string' ? output : JSON.stringify(output, null, 2));
  } catch (error) {
    if (error instanceof DomainError) {
      console.error(error.code + ': ' + error.message);
    } else {
      console.error(error instanceof Error ? error.message : String(error));
    }
    process.exitCode = 1;
  }
}
