import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseGlossary, parseCatalog } from '../src/glossary.js';
import { VariantEngine, parseVariantInput } from '../src/variants.js';
import type { VariantReport } from '../src/model.js';

function sampleJson(name: string): any {
  return JSON.parse(readFileSync('samples/' + name + '.json', 'utf8'));
}

const glossary = parseGlossary(sampleJson('glossary'));
const catalog = parseCatalog(sampleJson('catalog'), glossary);
const engine = new VariantEngine(glossary, catalog);

function analyzeSample(name: string): VariantReport {
  return engine.analyze(parseVariantInput(sampleJson(name)));
}

function variant(report: VariantReport, id: string) {
  const found = report.variants.find(item => item.variantId === id);
  if (!found) {
    throw new Error('缺少变体报告: ' + id);
  }
  return found;
}

function canonical(report: VariantReport, language: 'zh' | 'en' | 'es', id: string): number | null {
  return report.bindings[language]!.canonical[id] ?? null;
}

function dimension(report: VariantReport, id: string, dim: string) {
  const found = variant(report, id).dimensions.find(item => item.dimension === dim);
  if (!found) {
    throw new Error(`变体 ${id} 缺少维度 ${dim}`);
  }
  return found;
}

const twoVariants = ['cotton-ankle', 'wool-crew'] as const;

test('跨语种换序：译文把中筒款提前，仍按实际变体正确对齐三语', () => {
  const report = analyzeSample('variant-reorder');
  assert.equal(report.verified, true);
  assert.deepEqual(report.findings, []);
  assert.deepEqual(report.languages, ['zh', 'en', 'es']);

  // 中文顺序：全棉短筒（V1）在前，羊毛中筒（V2）在后
  assert.equal(canonical(report, 'zh', 'cotton-ankle'), 0);
  assert.equal(canonical(report, 'zh', 'wool-crew'), 1);
  // 英/西顺序重排：羊毛中筒项在前，全棉短筒项在后
  for (const language of ['en', 'es'] as const) {
    assert.equal(canonical(report, language, 'cotton-ankle'), 1);
    assert.equal(canonical(report, language, 'wool-crew'), 0);
    assert.equal(report.bindings[language]!.ambiguous, false);
  }

  const expected: Record<string, { material: string; shaft: string }> = {
    'cotton-ankle': { material: 'cotton', shaft: 'shaft-ankle' },
    'wool-crew': { material: 'wool', shaft: 'shaft-crew' },
  };
  for (const id of twoVariants) {
    assert.equal(variant(report, id).status, 'confirmed');
    for (const [dim, concept] of [
      ['material', expected[id].material],
      ['shaft', expected[id].shaft],
      ['audience', 'audience-adult'],
    ] as const) {
      const comparison = dimension(report, id, dim);
      assert.equal(comparison.consistent, true);
      assert.deepEqual(comparison.conceptByLanguage.zh, [dim === 'audience' ? 'audience-adult' : concept]);
      assert.deepEqual(comparison.conceptByLanguage.en, [dim === 'audience' ? 'audience-adult' : concept]);
      assert.deepEqual(comparison.conceptByLanguage.es, [dim === 'audience' ? 'audience-adult' : concept]);
    }
  }

  // 共享成人限定从中文句尾移位到英文句首，位置可追溯
  const zhAudience = report.views.zh!.enumerations[0].items[1].sharedAttributes
    .find(item => item.concept === 'audience-adult')!;
  assert.equal(zhAudience.text, '成人款');
  assert.equal(zhAudience.scope, 'shared');
  const enFirstItem = report.views.en!.enumerations[0].items[0];
  assert.equal(enFirstItem.text, 'Adult wool crew');
  const enAudience = enFirstItem.sharedAttributes.find(item => item.concept === 'audience-adult')!;
  assert.equal(enAudience.text, 'Adult');
  assert.equal(enAudience.itemIndex, 0);

  // 句尾唯一商品词 socks 是两个并列项的共同主体：记录其作用范围覆盖整组各项
  const enGroup = report.views.en!.enumerations[0];
  assert.equal(enGroup.commonProduct.length, 1);
  assert.equal(enGroup.commonProduct[0].text, 'socks');
  assert.equal(enGroup.items[1].productMentions[0]?.text, 'socks');
  assert.equal(enGroup.items[0].productMentions.length, 0);
  // 中文规格行省略商品词时不阻断：商品身份由 productId 目录登记承担
  assert.equal(report.views.zh!.enumerations[0].commonProduct.length, 0);
});

test('共享修饰只出现一次（移位）或在每项重复，都归为所有规格', () => {
  const report = analyzeSample('variant-shared');
  assert.equal(report.verified, true);
  assert.deepEqual(report.findings, []);

  const sharedOf = (language: 'zh' | 'en' | 'es') =>
    report.views[language]!.enumerations.flatMap(group => group.items)
      .flatMap(item => item.sharedAttributes)
      .filter(item => item.concept === 'audience-adult');

  // 中文：成人款只在并列项之后出现一次，作用于两个规格
  const zhShared = sharedOf('zh');
  assert.equal(zhShared.length, 1);
  assert.equal(zhShared[0].text, '成人款');
  // 英文：每个并列项重复一次 Adult/adult
  assert.deepEqual(sharedOf('en').map(item => item.text), ['Adult', 'adult']);
  // 西语：每项重复 adultos
  assert.deepEqual(sharedOf('es').map(item => item.text), ['adultos', 'adultos']);

  for (const id of twoVariants) {
    const audience = dimension(report, id, 'audience');
    assert.deepEqual(audience.conceptByLanguage.zh, ['audience-adult']);
    assert.deepEqual(audience.conceptByLanguage.en, ['audience-adult']);
    assert.deepEqual(audience.conceptByLanguage.es, ['audience-adult']);
    assert.equal(variant(report, id).status, 'confirmed');
  }
  // 重复的共享词不参与变体自身签名，归属仍然唯一
  assert.equal(report.bindings.en!.ambiguous, false);
  assert.equal(report.bindings.es!.ambiguous, false);
});

test('共享成人款被逗号切成独立片段时仍归所有规格，不产生伪歧义', () => {
  const input = {
    productId: 'sport-sock-variants',
    texts: {
      zh: '全棉短筒及羊毛中筒，成人款',
      en: 'Adult wool crew and cotton ankle socks',
      es: 'Calcetines adultos de lana media caña y algodón tobillero',
    },
  };
  const report = engine.analyze(parseVariantInput(input));
  assert.equal(report.verified, true, JSON.stringify(report.findings));
  assert.equal(report.bindings.zh!.ambiguous, false);
  assert.equal(canonical(report, 'zh', 'cotton-ankle'), 0);
  assert.equal(canonical(report, 'zh', 'wool-crew'), 1);
  const audience = dimension(report, 'wool-crew', 'audience');
  assert.deepEqual(audience.conceptByLanguage.zh, ['audience-adult']);
  const zhShared = report.views.zh!.enumerations.flatMap(group => group.items)
    .flatMap(item => item.sharedAttributes).filter(e => e.concept === 'audience-adult');
  assert.equal(zhShared.length, 1);
  assert.equal(zhShared[0].text, '成人款');
});

test('同词但材料归属交换：整句词集不变仍判定争议并阻断，给出争议范围与受影响规格', () => {
  const report = analyzeSample('variant-swap');
  assert.equal(report.verified, false);

  const dispute = report.disputes.find(item => item.language === 'en')!;
  assert.ok(dispute, '应给出英文侧归属争议');
  assert.equal(dispute.code, 'variant-attribution-dispute');
  assert.equal(dispute.severity, 'blocking');
  assert.deepEqual(dispute.affectedVariants, ['cotton-ankle', 'wool-crew']);
  const quotes = dispute.quotes.en!.join(' ');
  for (const word of ['Adult cotton crew', 'wool ankle socks']) {
    assert.ok(quotes.includes(word), `争议摘录应包含 ${word}，实际: ${quotes}`);
  }
  // 文本与目录支持两种等价双射解释
  assert.equal(report.bindings.en!.ambiguous, true);
  assert.equal(report.bindings.en!.candidates.length, 2);
  for (const candidate of report.bindings.en!.candidates) {
    const itemIndexes = Object.values(candidate.mapping);
    assert.equal(new Set(itemIndexes).size, itemIndexes.length, '候选必须是项与变体的双射');
  }
  assert.ok(dispute.interpretations.length >= 2);
  // 材料维度在候选解释间存在不同归属
  assert.equal(dimension(report, 'cotton-ankle', 'material').disputed, true);
  assert.equal(dimension(report, 'wool-crew', 'material').disputed, true);
  assert.equal(variant(report, 'cotton-ankle').status, 'disputed');
  assert.equal(variant(report, 'wool-crew').status, 'disputed');

  const finding = report.findings.find(item => item.id === dispute.id)!;
  assert.equal(finding.severity, 'blocking');
  assert.ok(finding.languageSpans?.en?.length);
  // 中文原文与西语译文归属仍唯一正确，问题定位在英文交换
  assert.equal(report.bindings.zh!.ambiguous, false);
  assert.equal(report.bindings.es!.ambiguous, false);
  assert.equal(canonical(report, 'zh', 'cotton-ankle'), 0);
  assert.equal(canonical(report, 'zh', 'wool-crew'), 1);
});

test('组合输入：一项局部明确不能消除另一项归属不明，争议指向中文范围与 wool-crew', () => {
  const report = analyzeSample('variant-ambiguous');
  assert.equal(report.verified, false);

  const zhDispute = report.disputes.find(item => item.language === 'zh')!;
  assert.ok(zhDispute);
  assert.deepEqual(zhDispute.affectedVariants, ['wool-crew']);
  assert.ok(zhDispute.quotes.zh!.join('').includes('中筒'));
  assert.ok(zhDispute.interpretations.length === 2);

  const woolCrew = variant(report, 'wool-crew');
  assert.equal(woolCrew.status, 'disputed');
  const material = dimension(report, 'wool-crew', 'material');
  // 引擎不得用目录里的 wool 或相邻明确项把缺失材料补全
  assert.deepEqual(material.conceptByLanguage.zh, []);
  assert.deepEqual(material.conceptByLanguage.en, ['wool']);
  assert.deepEqual(material.conceptByLanguage.es, ['wool']);

  // 已局部明确的全棉短筒款不受另一项不明影响
  assert.equal(variant(report, 'cotton-ankle').status, 'confirmed');
  assert.equal(dimension(report, 'cotton-ankle', 'material').consistent, true);
  // 英/西译文本身完成了换序与共享移位，仍然正确
  assert.equal(canonical(report, 'en', 'wool-crew'), 0);
  assert.equal(canonical(report, 'en', 'cotton-ankle'), 1);
  assert.equal(report.findings.length, 1);
  assert.equal(report.findings[0].code, 'variant-attribution-dispute');
});

test('数量按具体规格归属并在三语间核对（2双=2 pairs=2 pares，3双同理）', () => {
  const report = analyzeSample('variant-quantities');
  assert.equal(report.verified, true);
  assert.deepEqual(report.findings, []);
  const expected: Record<string, number> = { 'cotton-ankle': 4, 'wool-crew': 6 };
  for (const id of twoVariants) {
    const check = variant(report, id).quantities.find(item => item.slot === 'package-pieces')!;
    assert.equal(check.owner, id);
    assert.equal(check.expected, expected[id]);
    assert.equal(check.consistent, true);
    for (const language of ['zh', 'en', 'es'] as const) {
      assert.equal(check.byLanguage[language]![0].normalized, expected[id]);
    }
  }
});

test('同一规格数量在译文中交换时产生 variant-quantity-mismatch 阻断', () => {
  const input = sampleJson('variant-quantities');
  const swapped = {
    ...input,
    texts: { ...input.texts, en: 'Adult cotton ankle 3 pairs and wool crew 2 pairs socks' },
  };
  const report = engine.analyze(parseVariantInput(swapped));
  assert.equal(report.verified, false);
  const quantityFindings = report.findings.filter(f => f.code === 'variant-quantity-mismatch');
  assert.ok(quantityFindings.length >= 1);
  assert.ok(quantityFindings.every(f => f.severity === 'blocking'));
  // 错误数量区间可追溯到英文具体数字单位
  const spans = quantityFindings.flatMap(f => f.languageSpans?.en ?? []);
  const quotes = spans.map(span =>
    swapped.texts.en!.slice(span.start, span.end)).join(' ');
  assert.ok(/3 pairs|2 pairs/.test(quotes));
});

test('两个相同并列项不会把两个目标变体重复匹配到同一项，歧义被报告', () => {
  const input = {
    productId: 'sport-sock-variants',
    texts: {
      zh: '全棉短筒及羊毛中筒成人款',
      en: 'Adult cotton ankle and cotton ankle socks',
    },
  };
  const report = engine.analyze(parseVariantInput(input));
  assert.equal(report.verified, false);
  assert.equal(report.bindings.en!.ambiguous, true);
  for (const candidate of report.bindings.en!.candidates) {
    const mapping = candidate.mapping;
    assert.equal(new Set(Object.values(mapping)).size, Object.keys(mapping).length);
    // 每个变体最多占用一个并列项
    assert.equal(Object.keys(mapping).length, 2);
  }
  assert.ok(report.disputes.some(d => d.language === 'en'));
});

test('输入与目录校验拒绝缺语言、非法编号、未登记商品和无变体目录', () => {
  assert.throws(
    () => parseVariantInput({ productId: 'sport-sock-variants', texts: { zh: '全棉短筒' } }),
    /至少提供一种译文/,
  );
  assert.throws(
    () => parseVariantInput({ productId: 'sport-sock-variants', texts: { en: 'cotton ankle' } }),
    /中文原文/,
  );
  assert.throws(
    () => parseVariantInput({ productId: 'bad id!', texts: { zh: 'x', en: 'y' } }),
    /不支持/,
  );
  assert.throws(
    () => engine.analyze(parseVariantInput({
      productId: 'unknown-product',
      texts: { zh: '全棉短筒', en: 'cotton ankle' },
    })),
    /商品未登记/,
  );
  assert.throws(
    () => engine.analyze(parseVariantInput({
      productId: 'sock-winter',
      texts: { zh: '冬季棉袜', en: 'Winter cotton socks' },
    })),
    /未填写变体归属/,
  );
  assert.throws(
    () => engine.analyze(parseVariantInput({
      productId: 'sport-sock-variants',
      variants: [{ id: 'ghost-variant' }],
      texts: { zh: '全棉短筒及羊毛中筒成人款', en: 'Adult cotton ankle and wool crew' },
    })),
    /登记的变体未在商品目录中定义/,
  );
});

test('规格目录解析拒绝未知术语、重复编号和越权属性', () => {
  const withUnknown = sampleJson('catalog');
  withUnknown[2].variants.items[0].concepts.push('not-a-concept');
  assert.throws(() => parseCatalog(withUnknown, glossary), /未登记的术语/);

  const duplicate = sampleJson('catalog');
  duplicate[2].variants.items.push({ ...duplicate[2].variants.items[0] });
  assert.throws(() => parseCatalog(duplicate, glossary), /规格编号/);

  const outsideAllowed = sampleJson('catalog');
  outsideAllowed[2].variants.items[0].concepts.push('gift-box');
  assert.throws(() => parseCatalog(outsideAllowed, glossary), /allowedConcepts/);

  const sharedOwnConflict = sampleJson('catalog');
  sharedOwnConflict[2].variants.items[0].concepts.push('audience-adult');
  assert.throws(() => parseCatalog(sharedOwnConflict, glossary), /同时是共享属性和规格自有属性/);
});

test('报告指纹对同一输入稳定，且三语证据区间可摘录原文', () => {
  const input = parseVariantInput(sampleJson('variant-reorder'));
  const a = engine.analyze(input);
  const b = engine.analyze(input);
  assert.equal(a.fingerprint, b.fingerprint);
  for (const dispute of a.disputes) {
    for (const language of Object.keys(dispute.quotes) as ('zh' | 'en' | 'es')[]) {
      const text = input.texts[language]!;
      for (const quote of dispute.quotes[language]!) {
        assert.ok(text.includes(quote));
      }
    }
  }
});
