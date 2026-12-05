import {
  type CatalogEntry, type Concept, type Glossary, type Language, type Span,
  type Sentence,
  type VariantProofInput, type VariantReport, type VariantLanguageView,
  type VariantItemView, type VariantEnumerationView, type VariantAttributeEvidence,
  type VariantComparison, type VariantComparisonStatus,
  type VariantDimensionComparison, type VariantDispute,
  type VariantAssignmentCandidate, type VariantLanguageBinding,
  type VariantRule, type VariantQuantityCheck,
  type Finding, type Mention, type Quantity, type VariantDimension,
  type VariantRegistration, type IssueCode,
  asArray, asId, asRecord, asText, checkUnique, compareSpans,
  contains, fail,
} from './model.js';
import { TermMatcher } from './glossary.js';
import { segment } from './text.js';
import { quantities as extractQuantities, equivalent } from './quantities.js';
import { digest } from './signature.js';

export const variantLanguages: Language[] = ['zh', 'en', 'es'];

export const languageLabels: Record<Language, string> = {
  zh: '中文原文',
  en: '英文译文',
  es: '西班牙文译文',
};

export const dimensionLabels: Record<VariantDimension, string> = {
  material: '材料',
  shaft: '筒长',
  audience: '适用人群',
  other: '属性',
};

export function parseVariantInput(value: unknown): VariantProofInput {
  const raw = asRecord(value, '变体校对输入');
  const productId = asId(raw.productId, '商品编号');
  const textsRaw = asRecord(raw.texts, '三语文案');
  const texts: Partial<Record<Language, string>> = {};
  for (const lang of variantLanguages) {
    const candidate = textsRaw[lang];
    if (candidate !== undefined && candidate !== null) {
      texts[lang] = asText(candidate, languageLabels[lang] + '变体描述', 20000);
    }
  }
  if (!texts.zh) {
    fail('INVALID_INPUT', '变体校对必须提供中文原文 texts.zh');
  }
  if (!texts.en && !texts.es) {
    fail('INVALID_INPUT', '变体校对至少提供一种译文 texts.en 或 texts.es');
  }
  const registrations: VariantRegistration[] = [];
  if (raw.variants !== undefined) {
    for (const item of asArray(raw.variants, '登记变体')) {
      const record = asRecord(item, '登记变体');
      registrations.push({
        id: asId(record.id, '变体编号'),
        name: record.name !== undefined && record.name !== null
          ? asText(record.name, '变体名称', 120)
          : undefined,
      });
    }
    checkUnique(registrations, item => item.id, '登记变体编号');
  }
  return { productId, registrations, texts };
}

export function dimensionOfConcept(concept: Concept): VariantDimension | undefined {
  if (concept.dimension) {
    return concept.dimension;
  }
  if (concept.category === 'material') {
    return 'material';
  }
  return undefined;
}

interface Separator {
  span: Span;
  tokenStart: number;
  tokenEnd: number;
  text: string;
}

interface Slot {
  tokenStart: number;
  tokenEnd: number;
  span: Span;
  text: string;
  mentions: Mention[];
  quantities: Quantity[];
}

interface InternalItem {
  ordinal: number;
  groupIndex: number;
  indexInGroup: number;
  span: Span;
  text: string;
  evidence: VariantAttributeEvidence[];
  /** 非共享维度概念，按维度聚合（含目录未登记的维度词） */
  dimConcepts: Map<VariantDimension, string[]>;
  sharedEvidence: VariantAttributeEvidence[];
  productMentions: Mention[];
  quantities: Quantity[];
}

interface InternalGroup {
  sentenceIndex: number;
  span: Span;
  separators: Separator[];
  itemSlots: Slot[];
  commonProduct: Mention[];
}

interface ParsedLanguage {
  language: Language;
  text: string;
  groups: InternalGroup[];
  items: InternalItem[];
  view: VariantLanguageView;
}

interface OwnerRule {
  kind: 'shared' | 'variant';
  variantId?: string;
}

const MAX_ITEMS = 8;

function separatorCandidates(sentence: Sentence, language: Language): Separator[] {
  const tokens = sentence.tokens;
  const result: Separator[] = [];
  const punctuationMarks = ['、', '，', ',', '；', ';', '&'];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const isPunctuationMark = token.kind === 'punctuation' &&
      (punctuationMarks.includes(token.surface) || punctuationMarks.includes(token.key));
    if (language === 'zh') {
      if (isPunctuationMark) {
        result.push({
          span: { start: token.start, end: token.end },
          tokenStart: i, tokenEnd: i + 1, text: token.surface,
        });
        continue;
      }
      if (token.kind === 'han' && (token.key === '及' || token.key === '和' || token.key === '与')) {
        result.push({
          span: { start: token.start, end: token.end },
          tokenStart: i, tokenEnd: i + 1, text: token.surface,
        });
        continue;
      }
      if (token.key === '以' && tokens[i + 1]?.key === '及') {
        const next = tokens[i + 1];
        result.push({
          span: { start: token.start, end: next.end },
          tokenStart: i, tokenEnd: i + 2,
          text: sentence.text.slice(token.start - sentence.start, next.end - sentence.start),
        });
        i++;
      }
    } else if (language === 'en') {
      if ((token.kind === 'word' && token.key === 'and') || isPunctuationMark) {
        result.push({
          span: { start: token.start, end: token.end },
          tokenStart: i, tokenEnd: i + 1, text: token.surface,
        });
      }
    } else {
      if ((token.kind === 'word' && (token.key === 'y' || token.key === 'e')) || isPunctuationMark) {
        result.push({
          span: { start: token.start, end: token.end },
          tokenStart: i, tokenEnd: i + 1, text: token.surface,
        });
      }
    }
  }
  return result
    .filter((sep, index, all) => index === 0 || sep.tokenStart >= all[index - 1].tokenEnd)
    .sort((a, b) => a.tokenStart - b.tokenStart);
}

export class VariantEngine {
  private readonly matcher: TermMatcher;
  private readonly catalog: Map<string, CatalogEntry>;
  private readonly concepts: Map<string, Concept>;

  constructor(
    private readonly glossary: Glossary,
    catalog: CatalogEntry[],
  ) {
    this.matcher = new TermMatcher(glossary);
    this.catalog = new Map(catalog.map(entry => [entry.id, entry]));
    this.concepts = new Map(glossary.concepts.map(concept => [concept.id, concept]));
  }

  private conceptLabel(id: string): string {
    return this.concepts.get(id)?.label ?? id;
  }

  private parseLanguage(
    language: Language,
    text: string,
    owner: Map<string, OwnerRule>,
  ): ParsedLanguage {
    const sentences = segment(text, language);
    if (!sentences.length) {
      fail('NO_SENTENCES', languageLabels[language] + '没有可分析的句段');
    }
    const term = this.matcher.analyze(sentences, language);
    const mentions = term.matches;
    const quantities = sentences.flatMap(sentence => extractQuantities(sentence, language));

    const groups: InternalGroup[] = [];
    for (const sentence of sentences) {
      const separators = separatorCandidates(sentence, language);
      const cuts: [number, number][] = [];
      let cursor = 0;
      for (const sep of separators) {
        if (sep.tokenStart < cursor) {
          continue;
        }
        cuts.push([cursor, sep.tokenStart]);
        cursor = sep.tokenEnd;
      }
      cuts.push([cursor, sentence.tokens.length]);

      const slots: Slot[] = [];
      for (const [tokenStart, tokenEnd] of cuts) {
        const range = sentence.tokens.slice(tokenStart, tokenEnd);
        const content = range.filter(token => token.kind !== 'punctuation');
        if (!content.length) {
          continue;
        }
        const start = content[0].start;
        const end = content[content.length - 1].end;
        const span = { start, end };
        slots.push({
          tokenStart,
          tokenEnd,
          span,
          text: text.slice(start, end),
          mentions: mentions.filter(mention => contains(span, mention)),
          quantities: quantities.filter(qty => contains(span, qty)),
        });
      }
      const dimensionSlotIndexes = slots
        .map((slot, index) => ({ slot, index }))
        .filter(({ slot }) => slot.mentions.some(mention =>
          dimensionOfConcept(this.concepts.get(mention.concept)!) !== undefined));
      if (dimensionSlotIndexes.length < 2) {
        continue;
      }
      const first = dimensionSlotIndexes[0].index;
      const last = dimensionSlotIndexes[dimensionSlotIndexes.length - 1].index;
      const itemSlots = slots.slice(first, last + 1);
      if (itemSlots.length < 2) {
        continue;
      }
      const groupSpan: Span = {
        start: itemSlots[0].span.start,
        end: itemSlots[itemSlots.length - 1].span.end,
      };
      const groupSeparators = separators.filter(sep =>
        contains(groupSpan, sep.span) &&
        !itemSlots.some(slot => contains(slot.span, sep.span)));
      const commonProduct = mentions.filter(mention =>
        this.concepts.get(mention.concept)?.category === 'product' &&
        itemSlots.some(slot => contains(slot.span, mention)));
      groups.push({
        sentenceIndex: sentence.index,
        span: groupSpan,
        separators: groupSeparators,
        itemSlots,
        commonProduct,
      });
    }

    const items: InternalItem[] = [];
    const viewEnumerations: VariantEnumerationView[] = [];
    let ordinal = 0;
    groups.forEach((group, groupIndex) => {
      const viewItems: VariantItemView[] = [];
      group.itemSlots.forEach((slot, indexInGroup) => {
        const evidence: VariantAttributeEvidence[] = [];
        const sharedEvidence: VariantAttributeEvidence[] = [];
        const dimConcepts = new Map<VariantDimension, string[]>();
        const pushDim = (dimension: VariantDimension, conceptId: string): void => {
          const list = dimConcepts.get(dimension) ?? [];
          if (!list.includes(conceptId)) {
            list.push(conceptId);
          }
          dimConcepts.set(dimension, list);
        };
        for (const mention of slot.mentions) {
          const concept = this.concepts.get(mention.concept);
          const dimension = concept ? dimensionOfConcept(concept) : undefined;
          if (!dimension) {
            continue;
          }
          const rule = owner.get(mention.concept);
          const scope = rule?.kind === 'shared'
            ? 'shared'
            : rule?.kind === 'variant'
              ? 'variant'
              : 'unattributed';
          const itemEvidence: VariantAttributeEvidence = {
            start: mention.start,
            end: mention.end,
            concept: mention.concept,
            dimension,
            text: mention.text,
            language,
            itemIndex: ordinal,
            scope,
          };
          evidence.push(itemEvidence);
          if (scope === 'shared') {
            sharedEvidence.push(itemEvidence);
          } else {
            pushDim(dimension, mention.concept);
          }
        }
        const item: InternalItem = {
          ordinal,
          groupIndex,
          indexInGroup,
          span: { ...slot.span },
          text: slot.text,
          evidence,
          dimConcepts,
          sharedEvidence,
          productMentions: slot.mentions.filter(m =>
            this.concepts.get(m.concept)?.category === 'product'),
          quantities: slot.quantities.map(qty => ({ ...qty })),
        };
        items.push(item);
        viewItems.push({
          index: ordinal,
          span: { ...slot.span },
          text: slot.text,
          attributes: evidence.filter(e => e.scope !== 'shared').map(e => ({ ...e })),
          sharedAttributes: sharedEvidence.map(e => ({ ...e })),
          productMentions: item.productMentions.map(m => ({ ...m })),
          quantities: item.quantities.map(q => ({ ...q })),
        });
        ordinal++;
      });
      viewEnumerations.push({
        sentenceIndex: group.sentenceIndex,
        span: { ...group.span },
        items: viewItems,
        separators: group.separators.map(sep => ({ ...sep.span })),
        commonProduct: group.commonProduct.map(m => ({ ...m })),
      });
    });

    const enumeratedSpans = groups.flatMap(group => group.itemSlots.map(slot => slot.span));
    const unattributed: VariantAttributeEvidence[] = [];
    for (const mention of mentions) {
      const concept = this.concepts.get(mention.concept);
      const dimension = concept ? dimensionOfConcept(concept) : undefined;
      if (!dimension) {
        continue;
      }
      if (enumeratedSpans.some(span => contains(span, mention))) {
        continue;
      }
      unattributed.push({
        start: mention.start,
        end: mention.end,
        concept: mention.concept,
        dimension,
        text: mention.text,
        language,
        itemIndex: null,
        scope: 'unattributed',
      });
    }
    const contextMentions = mentions
      .filter(mention => dimensionOfConcept(this.concepts.get(mention.concept)!) === undefined)
      .map(mention => ({ ...mention }));

    const view: VariantLanguageView = {
      language,
      text,
      enumerations: viewEnumerations,
      unattributed,
      contextMentions,
      quantities: quantities.map(qty => ({ ...qty })),
    };
    return { language, text, groups, items, view };
  }

  /** 枚举全部最优“并列项 -> 目录变体”单射解释 */
  private assignItems(
    language: Language,
    items: InternalItem[],
    rules: VariantRule[],
  ): VariantLanguageBinding {
    const itemCount = items.length;
    const variantCount = rules.length;
    if (itemCount > MAX_ITEMS || variantCount > MAX_ITEMS) {
      fail('VARIANT_LIMIT', '单条变体校对最多支持 ' + MAX_ITEMS + ' 个并列项或规格');
    }
    const expectedDims = rules.map(rule => {
      const map = new Map<VariantDimension, string[]>();
      for (const conceptId of rule.concepts) {
        const dimension = dimensionOfConcept(this.concepts.get(conceptId)!);
        if (!dimension) {
          continue;
        }
        const list = map.get(dimension) ?? [];
        if (!list.includes(conceptId)) {
          list.push(conceptId);
        }
        map.set(dimension, list);
      }
      return map;
    });

    const pairCost = (item: InternalItem, variantIndex: number): number => {
      const expected = expectedDims[variantIndex];
      let cost = 0;
      const dimensions = new Set<VariantDimension>([
        ...expected.keys(), ...item.dimConcepts.keys(),
      ]);
      for (const dimension of dimensions) {
        const wanted = expected.get(dimension) ?? [];
        const observed = item.dimConcepts.get(dimension) ?? [];
        if (wanted.length && observed.length) {
          for (const id of wanted) {
            if (!observed.includes(id)) {
              cost += 2;
            }
          }
          for (const id of observed) {
            if (!wanted.includes(id)) {
              cost += 1;
            }
          }
        } else if (wanted.length) {
          cost += wanted.length;
        } else {
          cost += observed.length;
        }
      }
      return cost;
    };

    const candidates: VariantAssignmentCandidate[] = [];
    let best = Infinity;

    const record = (mapping: Record<string, number>, total: number): void => {
      if (total < best - 1e-9) {
        best = total;
        candidates.length = 0;
        candidates.push({ mapping, cost: total });
      } else if (Math.abs(total - best) <= 1e-9) {
        candidates.push({ mapping: { ...mapping }, cost: total });
      }
    };

    if (itemCount <= variantCount) {
      // 项不多于变体：每个并列项都分配一个互不相同的变体；未被选中的变体记为缺失。
      const assignment = new Array<number | null>(itemCount).fill(null);
      const usedVariants = new Set<number>();
      const dfsItems = (itemIndex: number, total: number): void => {
        if (total > best + 1e-9) {
          return;
        }
        if (itemIndex === itemCount) {
          const mapping: Record<string, number> = {};
          assignment.forEach((variantIndex, index) => {
            if (variantIndex !== null) {
              mapping[rules[variantIndex].id] = index;
            }
          });
          record(mapping, total);
          return;
        }
        for (let variantIndex = 0; variantIndex < variantCount; variantIndex++) {
          if (usedVariants.has(variantIndex)) {
            continue;
          }
          usedVariants.add(variantIndex);
          assignment[itemIndex] = variantIndex;
          dfsItems(itemIndex + 1, total + pairCost(items[itemIndex], variantIndex));
          usedVariants.delete(variantIndex);
          assignment[itemIndex] = null;
        }
      };
      dfsItems(0, 0);
    } else {
      // 项多于变体（例如共享说明被标点切成独立片段）：每个目录变体选择一个不同的项，
      // 剩余项不参与归属；含变体自身属性的剩余项由 analyze 另行报告。
      const chosenItem = new Array<number>(variantCount).fill(-1);
      const usedItems = new Set<number>();
      const dfsVariants = (variantIndex: number, total: number): void => {
        if (total > best + 1e-9) {
          return;
        }
        if (variantIndex === variantCount) {
          const mapping: Record<string, number> = {};
          rules.forEach((rule, index) => {
            mapping[rule.id] = chosenItem[index];
          });
          record(mapping, total);
          return;
        }
        for (let itemIndex = 0; itemIndex < itemCount; itemIndex++) {
          if (usedItems.has(itemIndex)) {
            continue;
          }
          usedItems.add(itemIndex);
          chosenItem[variantIndex] = itemIndex;
          dfsVariants(variantIndex + 1, total + pairCost(items[itemIndex], variantIndex));
          usedItems.delete(itemIndex);
          chosenItem[variantIndex] = -1;
        }
      };
      dfsVariants(0, 0);
    }

    const canonical: Record<string, number | null> = {};
    const first = candidates[0];
    for (const rule of rules) {
      canonical[rule.id] = first && first.mapping[rule.id] !== undefined
        ? first.mapping[rule.id]
        : null;
    }
    return {
      language,
      itemCount,
      bestCost: best === Infinity ? 0 : best,
      candidates,
      canonical,
      ambiguous: candidates.length > 1,
    };
  }

  analyze(input: VariantProofInput): VariantReport {
    const product = this.catalog.get(input.productId);
    if (!product) {
      fail('UNKNOWN_PRODUCT', '商品未登记: ' + input.productId);
    }
    const catalogVariants = product.variants;
    if (!catalogVariants) {
      fail('VARIANT_CATALOG_MISSING',
        '商品目录未填写变体归属（variants），无法办理多规格校对: ' + input.productId);
    }
    for (const registration of input.registrations) {
      if (!catalogVariants.items.some(rule => rule.id === registration.id)) {
        fail('VARIANT_REGISTRATION', '登记的变体未在商品目录中定义: ' + registration.id);
      }
    }
    const registered: VariantRegistration[] = input.registrations.length
      ? input.registrations.map(registration => ({
          ...registration,
          name: registration.name
            ?? catalogVariants.items.find(rule => rule.id === registration.id)?.name,
        }))
      : catalogVariants.items.map(rule => ({ id: rule.id, name: rule.name }));

    const owner = new Map<string, OwnerRule>();
    for (const conceptId of catalogVariants.sharedConcepts) {
      owner.set(conceptId, { kind: 'shared' });
    }
    for (const rule of catalogVariants.items) {
      for (const conceptId of rule.concepts) {
        owner.set(conceptId, { kind: 'variant', variantId: rule.id });
      }
    }

    const languages = variantLanguages.filter(lang => input.texts[lang] !== undefined);
    const parsed = new Map<Language, ParsedLanguage>();
    const bindings = new Map<Language, VariantLanguageBinding>();
    for (const language of languages) {
      const text = input.texts[language]!;
      const result = this.parseLanguage(language, text, owner);
      parsed.set(language, result);
      const binding = this.assignItems(language, result.items, catalogVariants.items);
      bindings.set(language, binding);
    }

    const disputes: VariantDispute[] = [];
    const findingMap = new Map<string, Finding>();
    const addFinding = (input: {
      code: IssueCode;
      severity: Finding['severity'];
      message: string;
      language?: Language;
      spans?: Span[];
      languageSpans?: Partial<Record<Language, Span[]>>;
      related?: string[];
      dispute?: {
        language: Language;
        spans: Span[];
        affectedVariants: string[];
        interpretations: string[];
        related: string[];
      };
    }): string => {
      const languageSpans = input.languageSpans ?? (input.language && input.spans
        ? { [input.language]: input.spans }
        : undefined);
      const source: Span[] = input.language === 'zh' ? (input.spans ?? []) : [];
      const target: Span[] = input.language !== 'zh' && input.language
        ? (input.spans ?? [])
        : [];
      const related = [...new Set(input.related ?? [])].sort();
      const spans = (input.spans ?? []).map(spanOfCopy).sort(compareSpans);
      const id = digest({
        code: input.code, source: source.map(spanOfCopy),
        target: target.map(spanOfCopy), related, languageSpans,
      }).slice(0, 24);
      if (!findingMap.has(id)) {
        findingMap.set(id, {
          id,
          code: input.code,
          severity: input.severity,
          message: input.message,
          source: source.map(spanOfCopy).sort(compareSpans),
          target: target.map(spanOfCopy).sort(compareSpans),
          related,
          ...(languageSpans ? { languageSpans } : {}),
        });
      }
      if (input.dispute) {
        const quotes: Partial<Record<Language, string[]>> = {};
        if (input.language && input.spans) {
          quotes[input.language] = input.spans.map(span =>
            parsed.get(input.language!)!.text.slice(span.start, span.end));
        }
        disputes.push({
          id,
          code: input.code,
          severity: input.severity,
          message: input.message,
          language: input.dispute.language,
          spans: input.dispute.spans.map(spanOfCopy).sort(compareSpans),
          quotes,
          affectedVariants: [...new Set(input.dispute.affectedVariants)].sort(),
          interpretations: input.dispute.interpretations,
          related: input.dispute.related.sort(),
        });
      }
      return id;
    };

    const variantName = (id: string): string =>
      catalogVariants.items.find(rule => rule.id === id)?.name ?? id;

    /* 1. 枚举归属歧义：同一语言存在多个等价双射解释 */
    for (const language of languages) {
      const result = parsed.get(language)!;
      const binding = bindings.get(language)!;
      if (binding.ambiguous && result.items.length >= 2) {
        const affected = new Set<string>();
        for (const candidate of binding.candidates) {
          Object.keys(candidate.mapping).forEach(id => affected.add(id));
        }
        const spans: Span[] = [];
        for (const item of result.items) {
          spans.push({ ...item.span });
          for (const evidence of item.evidence) {
            spans.push({ start: evidence.start, end: evidence.end });
          }
        }
        const interpretations = binding.candidates.slice(0, 6).map((candidate, index) => {
          const parts = catalogVariants.items.map(rule => {
            const itemIndex = candidate.mapping[rule.id];
            const item = itemIndex === undefined ? undefined : result.items[itemIndex];
            return item
              ? `第${itemIndex + 1}项“${item.text}”→${variantName(rule.id)}`
              : `${variantName(rule.id)}未在该语言出现`;
          });
          return `解释 ${index + 1}：${parts.join('；')}`;
        });
        addFinding({
          code: 'variant-attribution-dispute',
          severity: 'blocking',
          language,
          spans: mergeSpans(spans),
          related: [...affected],
          message: `${languageLabels[language]}的并列规格存在多种等价归属，无法确定材料、筒长等属性各属于哪一款`,
          dispute: {
            language,
            spans: mergeSpans(spans),
            affectedVariants: [...affected],
            interpretations,
            related: [...affected],
          },
        });
      }
    }

    /* 2. 逐变体、逐语言比较材料与适用人群（含筒长） */
    const comparisons: VariantComparison[] = [];
    const disputedVariantIds = new Set<string>();
    for (const rule of catalogVariants.items) {
      const expectedByDimension: Partial<Record<VariantDimension, string[]>> = {};
      const expectedAll = new Set<string>(rule.concepts);
      for (const conceptId of rule.concepts) {
        const dimension = dimensionOfConcept(this.concepts.get(conceptId)!);
        if (!dimension) {
          continue;
        }
        const list = expectedByDimension[dimension] ?? [];
        list.push(conceptId);
        expectedByDimension[dimension] = list;
      }
      for (const conceptId of catalogVariants.sharedConcepts) {
        expectedAll.add(conceptId);
        const dimension = dimensionOfConcept(this.concepts.get(conceptId)!);
        if (!dimension) {
          continue;
        }
        const list = expectedByDimension[dimension] ?? [];
        if (!list.includes(conceptId)) {
          list.push(conceptId);
        }
        expectedByDimension[dimension] = list;
      }

      const bindingsView: VariantComparison['bindings'] = {};
      const dimensionComparisons: VariantDimensionComparison[] = [];
      const statusReasons: VariantComparisonStatus[] = [];
      const affectedLanguages: Language[] = [];

      const dimensions = new Set<VariantDimension>(Object.keys(expectedByDimension) as VariantDimension[]);
      for (const language of languages) {
        const binding = bindings.get(language)!;
        const itemIndex = binding.canonical[rule.id] ?? null;
        const item = itemIndex === null ? undefined : parsed.get(language)!.items[itemIndex];
        bindingsView[language] = {
          itemIndex,
          ambiguous: binding.ambiguous,
          cost: item ? this.pairCostFor(item, rule) : 0,
        };
        if (binding.ambiguous) {
          disputedVariantIds.add(rule.id);
        }
        if (itemIndex === null) {
          statusReasons.push('missing');
          affectedLanguages.push(language);
        }
      }

      for (const dimension of dimensions) {
        const expected = expectedByDimension[dimension]!;
        const conceptByLanguage: VariantDimensionComparison['conceptByLanguage'] = {};
        let consistent = true;
        let disputed = false;
        for (const language of languages) {
          const result = parsed.get(language)!;
          const binding = bindings.get(language)!;
          const isSharedDimension = catalogVariants.sharedConcepts.some(id =>
            dimensionOfConcept(this.concepts.get(id)!) === dimension);
          let observed: string[] = [];
          if (isSharedDimension) {
            observed = collectSharedConcepts(result, dimension);
          } else {
            const itemIndex = binding.canonical[rule.id] ?? null;
            const item = itemIndex === null ? undefined : result.items[itemIndex];
            observed = item ? (item.dimConcepts.get(dimension) ?? []) : [];
            // 归属歧义时，列出各候选解释下该变体在该维度的可能概念集合
            if (binding.ambiguous) {
              const possibilities = new Set<string>();
              for (const candidate of binding.candidates) {
                const candidateItemIndex = candidate.mapping[rule.id];
                const candidateItem = candidateItemIndex === undefined
                  ? undefined : result.items[candidateItemIndex];
                for (const id of candidateItem?.dimConcepts.get(dimension) ?? []) {
                  possibilities.add(id);
                }
              }
              if (possibilities.size > 1) {
                disputed = true;
                disputedVariantIds.add(rule.id);
              }
            }
          }
          conceptByLanguage[language] = observed;
          if (!sameStringSet(observed, expected)) {
            consistent = false;
            if (!affectedLanguages.includes(language)) {
              affectedLanguages.push(language);
            }
          }
        }
        dimensionComparisons.push({ dimension, expected, conceptByLanguage, consistent, disputed });
      }

      /* 3. 唯一归属但某维度缺词：局部明确不能消除另一项不明归属 */
      for (const dimensionComp of dimensionComparisons) {
        if (dimensionComp.disputed) {
          continue;
        }
        const isSharedDim = catalogVariants.sharedConcepts.some(id =>
          dimensionOfConcept(this.concepts.get(id)!) === dimensionComp.dimension);
        for (const language of languages) {
          const binding = bindings.get(language)!;
          if (binding.ambiguous) {
            continue;
          }
          const observed = dimensionComp.conceptByLanguage[language] ?? [];
          if (observed.length === 0 && dimensionComp.expected.length > 0 && !isSharedDim) {
            const result = parsed.get(language)!;
            const itemIndex = binding.canonical[rule.id] ?? null;
            const item = itemIndex === null ? undefined : result.items[itemIndex];
            const anchorSpans: Span[] = item
              ? [item.span, ...item.evidence.map(e => ({ start: e.start, end: e.end }))]
              : [];
            const dimLabel = dimensionLabels[dimensionComp.dimension];
            addFinding({
              code: 'variant-attribution-dispute',
              severity: 'blocking',
              language,
              spans: mergeSpans(anchorSpans),
              related: [rule.id, ...dimensionComp.expected],
              message: `${languageLabels[language]}中规格“${rule.name}”（${rule.id}）缺少${dimLabel}归属，` +
                '相邻项已明确也不能据此推定本项',
              dispute: {
                language,
                spans: mergeSpans(anchorSpans),
                affectedVariants: [rule.id],
                interpretations: [
                  `第${(itemIndex ?? 0) + 1}项“${item?.text ?? ''}”是规格 ${rule.name}，但省略了${dimLabel}表达，需要补写`,
                  `该项也可能属于未登记${dimLabel}的其他规格；不能按目录剩余变体或相邻明确项自动分配`,
                ],
                related: [rule.id, ...dimensionComp.expected],
              },
            });
            disputedVariantIds.add(rule.id);
            statusReasons.push('disputed');
          } else if (!sameStringSet(observed, dimensionComp.expected)) {
            // 唯一归属下的维度错配（材料/人群交换等）
            const result = parsed.get(language)!;
            const itemIndex = binding.canonical[rule.id] ?? null;
            const item = itemIndex === null ? undefined : result.items[itemIndex];
            const evidenceSpans: Span[] = item
              ? item.evidence
                .filter(e => e.dimension === dimensionComp.dimension)
                .map(e => ({ start: e.start, end: e.end }))
              : [];
            const observedLabels = observed.map(id => this.conceptLabel(id)).join('/');
            const expectedLabels = dimensionComp.expected.map(id => this.conceptLabel(id)).join('/');
            addFinding({
              code: 'variant-attribute-mismatch',
              severity: 'blocking',
              language,
              spans: mergeSpans(evidenceSpans.length ? evidenceSpans : item ? [item.span] : []),
              related: [rule.id, ...dimensionComp.expected, ...observed],
              message: `规格“${rule.name}”的${dimensionLabels[dimensionComp.dimension]}在${languageLabels[language]}为“${observedLabels || '缺失'}”，` +
                `目录/原文要求“${expectedLabels}”，按实际变体比对不一致`,
            });
            statusReasons.push('mismatch');
          }
        }
      }

      /* 4. 数量按具体规格/共享归属核对 */
      const quantityChecks: VariantComparison['quantities'] = [];
      const quantityRules = [
        ...rule.quantities.map(q => ({ rule: q, owner: rule.id as string | 'all' })),
        ...catalogVariants.sharedQuantities.map(q => ({ rule: q, owner: 'all' as const })),
      ];
      for (const { rule: qtyRule, owner } of quantityRules) {
        const byLanguage: VariantQuantityCheck['byLanguage'] = {};
        const mismatchByLanguage: Partial<Record<Language, Span[]>> = {};
        let hasEvidence = false;
        let consistent = true;
        for (const language of languages) {
          const result = parsed.get(language)!;
          let qtys: Quantity[];
          if (owner === 'all') {
            qtys = result.view.quantities.filter(q => q.kind === qtyRule.kind);
          } else {
            const itemIndex = bindings.get(language)!.canonical[rule.id] ?? null;
            qtys = itemIndex === null ? [] : result.items[itemIndex].quantities
              .filter(q => q.kind === qtyRule.kind);
          }
          if (qtys.length) {
            hasEvidence = true;
            byLanguage[language] = qtys.map(q => ({
              text: q.text, normalized: q.normalized, span: { start: q.start, end: q.end },
            }));
            if (!qtys.some(q => equivalent(q.normalized, qtyRule.value))) {
              consistent = false;
              mismatchByLanguage[language] = qtys.map(q => ({ start: q.start, end: q.end }));
            }
          }
        }
        if (hasEvidence && !consistent) {
          const allMismatchSpans = Object.values(mismatchByLanguage).flat();
          addFinding({
            code: 'variant-quantity-mismatch',
            severity: 'blocking',
            spans: mergeSpans(allMismatchSpans),
            languageSpans: mismatchByLanguage,
            related: [rule.id, qtyRule.slot],
            message: `规格“${rule.name}”的数量槽位 ${qtyRule.slot} 与目录规范值或其他语言不一致`,
          });
        }
        quantityChecks.push({
          slot: qtyRule.slot,
          owner,
          kind: qtyRule.kind,
          expected: qtyRule.value,
          byLanguage,
          consistent: hasEvidence ? consistent : true,
        });
      }

      let status: VariantComparisonStatus;
      if (disputedVariantIds.has(rule.id) || statusReasons.includes('disputed')) {
        status = 'disputed';
      } else if (statusReasons.includes('mismatch')) {
        status = 'mismatch';
      } else if (statusReasons.includes('missing')) {
        status = 'missing';
      } else {
        status = 'confirmed';
      }
      comparisons.push({
        variantId: rule.id,
        name: rule.name,
        ownConcepts: [...rule.concepts],
        expectedConcepts: [...expectedAll].sort(),
        expectedByDimension,
        bindings: bindingsView,
        dimensions: dimensionComparisons,
        quantities: quantityChecks,
        status,
        affectedLanguages: [...new Set(affectedLanguages)].sort(),
      });
    }

    /* 5. 目录共享属性在某语言完全没有表达 */
    for (const conceptId of catalogVariants.sharedConcepts) {
      const dimension = dimensionOfConcept(this.concepts.get(conceptId)!);
      for (const language of languages) {
        const result = parsed.get(language)!;
        const found = dimension
          ? result.view.enumerations.flatMap(group => group.items)
            .flatMap(item => item.sharedAttributes)
            .some(e => e.concept === conceptId)
          : result.view.contextMentions.some(m => m.concept === conceptId);
        if (!found) {
          addFinding({
            code: 'variant-missing-description',
            severity: 'blocking',
            language,
            related: [conceptId, ...catalogVariants.items.map(rule => rule.id)],
            message: `${languageLabels[language]}缺少所有规格共享的“${this.conceptLabel(conceptId)}”表达`,
          });
          for (const rule of catalogVariants.items) {
            disputedVariantIds.add(rule.id);
          }
        }
      }
    }

    /* 6. 维度词不在目录归属规则中 / 术语不在商品允许范围 */
    for (const language of languages) {
      const result = parsed.get(language)!;
      const binding = bindings.get(language)!;
      // 并列项多于登记变体：未被首选双射引用、且自带变体维度属性的项归属不明
      if (result.items.length > catalogVariants.items.length) {
        const usedItemIndexes = new Set(
          Object.values(binding.canonical).filter((value): value is number => value !== null),
        );
        for (const item of result.items) {
          if (usedItemIndexes.has(item.ordinal) || item.dimConcepts.size === 0) {
            continue;
          }
          addFinding({
            code: 'variant-attribution-dispute',
            severity: 'blocking',
            language,
            spans: [{ start: item.span.start, end: item.span.end }],
            related: catalogVariants.items.map(rule => rule.id),
            message: `${languageLabels[language]}的并列项“${item.text}”数量多于目录登记的规格，无法归入任何具名变体`,
            dispute: {
              language,
              spans: [{ start: item.span.start, end: item.span.end }],
              affectedVariants: catalogVariants.items.map(rule => rule.id),
              interpretations: [
                `该项可能是目录未登记的新规格，需要先在商品目录登记变体`,
                '也可能是被标点误切的共享说明，应调整文案或目录归属规则',
              ],
              related: catalogVariants.items.map(rule => rule.id),
            },
          });
        }
      }
      for (const item of result.items) {
        for (const evidence of item.evidence) {
          if (!owner.has(evidence.concept)) {
            addFinding({
              code: 'variant-unexpected-attribute',
              severity: 'blocking',
              language,
              spans: [{ start: evidence.start, end: evidence.end }],
              related: [evidence.concept],
              message: `${languageLabels[language]}的“${evidence.text}”（${this.conceptLabel(evidence.concept)}）不属于目录登记的任何规格属性`,
            });
          }
        }
      }
      for (const mention of result.view.contextMentions) {
        if (!product.allowedConcepts.includes(mention.concept)) {
          addFinding({
            code: 'unexpected-term',
            severity: 'blocking',
            language,
            spans: [{ start: mention.start, end: mention.end }],
            related: [mention.concept],
            message: `${languageLabels[language]}表达了不属于本商品允许范围的术语 ${mention.concept}`,
          });
        }
      }
      for (const evidence of result.view.unattributed) {
        const rule = owner.get(evidence.concept);
        addFinding({
          code: 'variant-attribution-dispute',
          severity: 'blocking',
          language,
          spans: [{ start: evidence.start, end: evidence.end }],
          related: [evidence.concept, ...(rule?.variantId ? [rule.variantId] : [])],
          message: `${languageLabels[language]}的“${evidence.text}”不在任何并列规格项内，归属不能确定`,
          dispute: {
            language,
            spans: [{ start: evidence.start, end: evidence.end }],
            affectedVariants: rule?.variantId ? [rule.variantId] : catalogVariants.items.map(r => r.id),
            interpretations: [
              `该词可能修饰同句中的某个并列规格，需要运营按商品页结构指定`,
              '也可能是与具体规格无关的正文说明，应移出规格标题或改写清楚',
            ],
            related: [evidence.concept],
          },
        });
      }
    }

    const findings = [...findingMap.values()].sort((a, b) =>
      Number(b.severity === 'blocking') - Number(a.severity === 'blocking')
      || (a.languageSpans?.zh?.[0]?.start ?? a.source[0]?.start ?? Infinity)
        - (b.languageSpans?.zh?.[0]?.start ?? b.source[0]?.start ?? Infinity)
      || a.id.localeCompare(b.id));

    const core: Omit<VariantReport, 'fingerprint'> = {
      glossaryVersion: this.glossary.version,
      productId: input.productId,
      verified: findings.every(finding => finding.severity !== 'blocking') && disputes.length === 0,
      languages,
      registered,
      sharedConcepts: [...catalogVariants.sharedConcepts].sort(),
      views: Object.fromEntries([...parsed.entries()].map(([lang, result]) => [lang, result.view])),
      bindings: Object.fromEntries([...bindings.entries()].map(([lang, binding]) => [lang, binding])),
      variants: comparisons,
      disputes: disputes.sort((a, b) => a.id.localeCompare(b.id)),
      findings,
    };
    return {
      fingerprint: digest({ input, glossaryVersion: this.glossary.version, product, report: core }),
      ...core,
    };
  }

  private pairCostFor(item: InternalItem, rule: VariantRule): number {
    // 与 assignItems 的成本口径一致：按维度比较目录预期与并列项实际归属
    const expected = new Map<VariantDimension, string[]>();
    for (const conceptId of rule.concepts) {
      const dimension = dimensionOfConcept(this.concepts.get(conceptId)!);
      if (!dimension) {
        continue;
      }
      const list = expected.get(dimension) ?? [];
      list.push(conceptId);
      expected.set(dimension, list);
    }
    let cost = 0;
    const dimensions = new Set<VariantDimension>([...expected.keys(), ...item.dimConcepts.keys()]);
    for (const dimension of dimensions) {
      const wanted = expected.get(dimension) ?? [];
      const observed = item.dimConcepts.get(dimension) ?? [];
      if (wanted.length && observed.length) {
        for (const id of wanted) {
          if (!observed.includes(id)) {
            cost += 2;
          }
        }
        for (const id of observed) {
          if (!wanted.includes(id)) {
            cost += 1;
          }
        }
      } else if (wanted.length) {
        cost += wanted.length;
      } else {
        cost += observed.length;
      }
    }
    return cost;
  }
}

function spanOfCopy(span: Span): Span {
  return { start: span.start, end: span.end };
}

function mergeSpans(spans: Span[]): Span[] {
  const sorted = spans.map(spanOfCopy).filter(s => s.end > s.start).sort(compareSpans);
  const merged: Span[] = [];
  for (const span of sorted) {
    const last = merged.at(-1);
    if (last && span.start <= last.end) {
      last.end = Math.max(last.end, span.end);
    } else {
      merged.push({ ...span });
    }
  }
  return merged;
}

function sameStringSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  const sortedLeft = [...left].sort();
  const sortedRight = [...right].sort();
  return sortedLeft.every((value, index) => value === sortedRight[index]);
}

function collectSharedConcepts(result: ParsedLanguage, dimension: VariantDimension): string[] {
  const concepts = new Set<string>();
  for (const group of result.view.enumerations) {
    for (const item of group.items) {
      for (const evidence of item.sharedAttributes) {
        if (evidence.dimension === dimension) {
          concepts.add(evidence.concept);
        }
      }
    }
  }
  return [...concepts];
}
